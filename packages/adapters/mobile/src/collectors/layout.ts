import { PlainExecutor, execOrThrow } from "@perfgym/core";
import type { MetricCollector, MetricResult } from "@perfgym/core";

export function parseLayoutTime(output: string): number {
  const explicit = output.match(/layout_time_ms\s*[:=]\s*(\d+(?:\.\d+)?)/i);
  if (explicit) return parseFloat(explicit[1]);
  const generic = output.match(/layout(?:[_\s]time)?[^0-9]*(\d+(?:\.\d+)?)\s*ms/i);
  return generic ? parseFloat(generic[1]) : 0;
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
