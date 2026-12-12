import { PlainExecutor, execOrThrow } from "@perfgym/core";
import type { MetricCollector, MetricResult } from "@perfgym/core";

export function parseDexSize(output: string): number {
  const m = output.match(/(\d+)\s*bytes/i) || output.match(/dex[:\s]+(\d+)/i);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Gradle is not a Node process, so the mobile adapter always uses the plain
 * executor rather than the Node-permission backend (Map 15, #95).
 */
export class DexSizeCollector implements MetricCollector {
  readonly name = "dex";
  private readonly executor = new PlainExecutor();
  constructor(private readonly command: string) {}
  async collect(): Promise<MetricResult> {
    const { stdout, stderr } = await execOrThrow(this.executor, this.command, { timeoutMs: 30000 });
    const value = parseDexSize(`${stdout}\n${stderr}`);
    if (value <= 0) throw new Error("dex size not found");
    return { name: "dex_size_bytes", value, unit: "bytes", improved: false, deltaPercent: 0 };
  }
}
