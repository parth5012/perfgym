import { PlainExecutor, execOrThrow, computeBenchmarkDistribution } from "../../../core/src/index.js";
import type { MetricCollector, BenchmarkDistribution } from "../../../core/src/index.js";

export function parseDurations(output: string): number[] {
  const matches = output.match(/(?:duration_ms|ms)\s*[:=]\s*(-?\d+(?:\.\d+)?)/gi) ?? [];
  return matches
    .map((m) => {
      const n = m.match(/(-?\d+(?:\.\d+)?)\s*$/);
      return n ? parseFloat(n[1]) : NaN;
    })
    .filter((n) => Number.isFinite(n));
}

/**
 * Profiler commands (node --prof, py-spy, cargo-flamegraph) are not Node
 * processes, so the observability adapter uses the plain executor (Map 15, #93).
 */
export class CpuFlameGraphCollector implements MetricCollector {
  readonly name = "flamegraph";
  private readonly executor = new PlainExecutor();

  constructor(private readonly command: string, private readonly unit: string = "ms") {}

  async collect(): Promise<BenchmarkDistribution> {
    const { stdout, stderr } = await execOrThrow(this.executor, this.command, { timeoutMs: 30000 });
    const samples = parseDurations(`${stdout}\n${stderr}`);
    if (samples.length === 0) throw new Error("no durations parsed");
    return computeBenchmarkDistribution(samples, this.unit);
  }
}
