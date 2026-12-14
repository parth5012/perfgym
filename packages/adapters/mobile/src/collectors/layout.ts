import { PlainExecutor, execOrThrow } from "../../../../core/src/index.js";
import type { MetricCollector, MetricResult } from "../../../../core/src/index.js";

export function parseLayoutTime(output: string): number {
  // Evaluate one line at a time: a layout label on one line and a timing on a
  // different line (e.g. stdout "layout unavailable" + stderr "took 250 ms")
  // must not combine into a measurement.
  const lines = output.split(/\r?\n/);
  // The explicit metric wins wherever it appears in the stream.
  for (const line of lines) {
    const explicit = line.match(/layout_time_ms\s*[:=]\s*(\d+(?:\.\d+)?)/i);
    if (explicit) return parseFloat(explicit[1]);
  }
  for (const line of lines) {
    if (!/layout/i.test(line)) continue;
    const generic = line.match(/layout(?:[_\s]time)?\s*(?:took|:|=)?\s*(\d+(?:\.\d+)?)\s*ms/i);
    if (generic) return parseFloat(generic[1]);
  }
  return 0;
}

/**
 * Gradle is not a Node process, so the mobile adapter always uses the plain
 * executor rather than the Node-permission backend (Map 15, #95).
 */
export class LayoutTimeCollector implements MetricCollector {
  readonly name = "layout";
  private readonly executor = new PlainExecutor();
  constructor(private readonly command: string) {}
  async collect(): Promise<MetricResult> {
    const { stdout, stderr } = await execOrThrow(this.executor, this.command, { timeoutMs: 30000 });
    const value = parseLayoutTime(`${stdout}\n${stderr}`);
    if (value <= 0) throw new Error("layout time not found");
    return { name: "layout_time_ms", value, unit: "ms", improved: false, deltaPercent: 0 };
  }
}
