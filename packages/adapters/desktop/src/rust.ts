import { PlainExecutor, execOrThrow, computeBenchmarkDistribution } from "../../../core/src/index.js";
import type { MetricCollector, BenchmarkDistribution } from "../../../core/src/index.js";

export function parseCargoBenchJson(output: string): number[] {
  const samples: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    try {
      const obj = JSON.parse(line);
      if (typeof obj?.mean?.estimate === "number" && Number.isFinite(obj.mean.estimate)) {
        samples.push(obj.mean.estimate);
      }
    } catch {}
  }
  return samples;
}

/**
 * cargo is not a Node process, so the desktop adapter uses the plain
 * executor rather than the Node-permission backend (Map 15, #96).
 */
export class RustCargoBenchCollector implements MetricCollector {
  readonly name = "cargo-bench";
  private readonly executor = new PlainExecutor();
  constructor(private readonly command: string) {}
  async collect(): Promise<BenchmarkDistribution> {
    const { stdout } = await execOrThrow(this.executor, this.command, { timeoutMs: 30000 });
    const samples = parseCargoBenchJson(stdout);
    if (samples.length === 0) throw new Error("no cargo bench samples parsed");
    const msSamples = samples.map((s) => s / 1e6);
    return computeBenchmarkDistribution(msSamples, "ms");
  }
}
