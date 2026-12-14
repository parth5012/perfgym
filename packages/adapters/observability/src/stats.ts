import type { BenchmarkDistribution } from "../../../core/src/index.js";
import { computeBenchmarkDistribution } from "../../../core/src/index.js";

export function computeDistribution(samples: number[], unit: string): BenchmarkDistribution {
  if (samples.length === 0) {
    throw new Error("no samples collected");
  }
  return computeBenchmarkDistribution(samples, unit);
}