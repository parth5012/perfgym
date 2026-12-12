import type { MetricCollector, BenchmarkDistribution } from "@perfgym/core";
import { computeDistribution } from "./stats.js";

export type SpanDurationProvider = () => number[] | Promise<number[]>;

/**
 * Minimal OTLP/JSON histogram payload for a batch of span durations.
 * Exported for tests; no exporter dependency is required.
 *
 * Each payload is an independent batch, so the point uses DELTA aggregation
 * temporality (1) rather than CUMULATIVE (2) and carries the aggregation
 * timestamps the OTLP metrics contract requires.
 */
export function buildOtlpPayload(
  durations: number[],
  unit: string,
  nowUnixNano: bigint = BigInt(Date.now()) * 1_000_000n,
): Record<string, unknown> {
  const sum = durations.reduce((a, b) => a + b, 0);
  const timestamp = nowUnixNano.toString();
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "perfgym" } }],
        },
        scopeMetrics: [
          {
            scope: { name: "@perfgym/adapter-observability" },
            metrics: [
              {
                name: "span.duration",
                unit,
                histogram: {
                  // 1 = DELTA: this batch only, not since process start.
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      startTimeUnixNano: timestamp,
                      timeUnixNano: timestamp,
                      count: durations.length,
                      sum,
                      min: durations.length ? Math.min(...durations) : 0,
                      max: durations.length ? Math.max(...durations) : 0,
                      bucketCounts: [durations.length],
                      explicitBounds: [],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Optional OTLP export (Map 15, #93): when `OTEL_EXPORTER_OTLP_ENDPOINT` is
 * set, POST the duration histogram to `/v1/metrics`. In-process summary is
 * always returned by the collector; export failures never break collection.
 */
export async function maybeExportOtlp(
  durations: number[],
  unit: string,
  deps: { fetch?: typeof fetch; env?: Record<string, string | undefined> } = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return false;
  const doFetch = deps.fetch ?? fetch;
  try {
    const response = await doFetch(`${endpoint.replace(/\/$/, "")}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildOtlpPayload(durations, unit)),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export class OtelSpanMetricCollector implements MetricCollector {
  readonly name = "otel-spans";

  constructor(
    private readonly provider: SpanDurationProvider,
    private readonly unit: string = "ms",
  ) {}

  async collect(): Promise<BenchmarkDistribution> {
    const durations = await this.provider();
    const dist = computeDistribution(durations, this.unit);
    // Fire-and-forget: the in-process distribution is the source of truth.
    maybeExportOtlp(durations, this.unit).catch(() => {});
    return dist;
  }
}
