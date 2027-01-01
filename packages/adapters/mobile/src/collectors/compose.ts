import { PlainExecutor, execOrThrow } from "../../../../core/src/index.js";
import type { MetricCollector, MetricResult } from "../../../../core/src/index.js";

export function parseRecompositionCount(output: string): number | null {
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/\brecomposition(?:_count|s)?\s*[:=]\s*(\d+)/i);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

/**
 * Gradle is not a Node process, so the mobile adapter always uses the plain
 * executor rather than the Node-permission backend (Map 15, #95).
 */
export class ComposeRecompositionCollector implements MetricCollector {
  readonly name = "compose";
  private readonly executor = new PlainExecutor();
  constructor(private readonly command: string) {}
  async collect(): Promise<MetricResult> {
    const { stdout, stderr } = await execOrThrow(this.executor, this.command, { timeoutMs: 30000 });
    const value = parseRecompositionCount(`${stdout}\n${stderr}`);
    if (value === null) throw new Error("recomposition count not found");
    return { name: "recomposition_count", value, unit: "count", improved: false, deltaPercent: 0 };
  }
}
