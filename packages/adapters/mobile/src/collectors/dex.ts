import { PlainExecutor, execOrThrow } from "../../../../core/src/index.js";
import type { MetricCollector, MetricResult } from "../../../../core/src/index.js";

export function parseDexSize(output: string): number | null {
  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    const explicit = line.match(/\bdex_size_bytes\s*[:=]\s*(\d+)/i);
    if (explicit) return parseInt(explicit[1], 10);
  }
  for (const line of lines) {
    const labeled = line.match(/\bdex\s*[:=]\s*(\d+)/i);
    if (labeled) return parseInt(labeled[1], 10);
  }
  for (const line of lines) {
    const fallback = line.match(/(\d+)\s*bytes/i);
    if (fallback) return parseInt(fallback[1], 10);
  }
  return null;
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
    if (value === null || value <= 0) throw new Error("dex size not found");
    return { name: "dex_size_bytes", value, unit: "bytes", improved: false, deltaPercent: 0 };
  }
}
