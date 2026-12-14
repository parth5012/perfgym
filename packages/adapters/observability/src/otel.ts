import type { MetricCollector, BenchmarkDistribution } from "../../../core/src/index.js";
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
  let min = 0;
  let max = 0;
  if (durations.length > 0) {
    min = durations[0];
    max = durations[0];
    // reduce, not Math.min(...spread): the spread overflows the stack on
    // large span batches (hundreds of thousands of samples).
    for (const d of durations) {
      if (d < min) min = d;
      if (d > max) max = d;
    }
  }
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
                      // protojson encodes uint64 as strings.
                      count: String(durations.length),
                      sum,
                      min,
                      max,
                      bucketCounts: [String(durations.length)],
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
  const base = endpoint.replace(/\/+$/, "");
  const url = base.endsWith("/v1/metrics") ? base : `${base}/v1/metrics`;
  const doFetch = deps.fetch ?? fetch;
  try {
    const response = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildOtlpPayload(durations, unit)),
      signal: AbortSignal.timeout(5000),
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
