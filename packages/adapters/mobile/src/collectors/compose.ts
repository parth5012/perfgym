import { PlainExecutor, execOrThrow } from "@perfgym/core";
import type { MetricCollector, MetricResult } from "@perfgym/core";

export function parseRecompositionCount(output: string): number {
  const m = output.match(/recomposition[s]?\s*[:=]\s*(\d+)/i);
  return m ? parseInt(m[1], 10) : 0;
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
    if (value <= 0) throw new Error("recomposition count not found");
    return { name: "recomposition_count", value, unit: "count", improved: false, deltaPercent: 0 };
  }
}
