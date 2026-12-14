import { PlainExecutor, execOrThrow } from "../../../../core/src/index.js";
import type { MetricCollector, MetricResult } from "../../../../core/src/index.js";

export function parseDexSize(output: string): number {
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/(\d+)\s*bytes/i) || line.match(/dex[:\s]+(\d+)/i);
    if (m) return parseInt(m[1], 10);
  }
  return 0;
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
