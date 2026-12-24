import type { MetricCollector, MetricResult } from "../../../../core/src/index.js";

export interface CdpCollectorOptions {
  /**
   * Either a `ws://` / `wss://` CDP target WebSocket URL or an `http://` / `https://`
   * remote-debugging base URL (auto-discovers the first page target via `/json/list`).
   */
  url?: string;
  /** Which metric to collect. Defaults to `js_heap_used_bytes`. */
  metric?: "js_heap_used_bytes" | "ipc_latency_ms";
  /** Expression evaluated for `ipc_latency_ms`. Defaults to `"1 + 1"`. */
  ipcExpression?: string;
  /** Request/connection timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number;
}

interface CdpResponse {
  id?: number;
  result?: {
    metrics?: Array<{ name?: string; value?: number }>;
    result?: { value?: unknown };
    exceptionDetails?: { text?: string };
  };
  error?: { message?: string };
}

async function resolveWebSocketUrl(rawUrl: string, timeoutMs: number): Promise<string> {
  if (rawUrl.startsWith("ws://") || rawUrl.startsWith("wss://")) {
    return rawUrl;
  }
  const base = rawUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`CDP target discovery failed with HTTP ${res.status}`);
  }
  const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
  const target =
    targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
    targets.find((t) => Boolean(t.webSocketDebuggerUrl));
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`No debuggable CDP WebSocket target found at ${base}/json/list`);
  }
  return target.webSocketDebuggerUrl;
}

/**
 * Zero-dependency Chrome DevTools Protocol metric collector (Map 15, #96).
 * Requires Node.js >= 22 (built-in `globalThis.WebSocket`).
 *
 * Used for Electron apps (or any Chromium/WebView2 target exposing CDP). Tauri
 * apps use `RustCargoBenchCollector` for their Rust side and do not need Electron.
 */
export class CdpMetricCollector implements MetricCollector {
  readonly name = "electron-cdp";

  constructor(private readonly options: CdpCollectorOptions = {}) {}

  async collect(): Promise<MetricResult> {
    if (!this.options.url) {
      throw new Error("CdpMetricCollector requires options.url (ws:// target or http:// debugging URL)");
    }
    const timeoutMs = this.options.timeoutMs ?? 10000;
    const wsUrl = await resolveWebSocketUrl(this.options.url, timeoutMs);
    const ws = new WebSocket(wsUrl);

    let nextId = 1;
    const pending = new Map<
      number,
      { resolve: (r: CdpResponse) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();

    const rejectAll = (err: Error) => {
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    };

    const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpResponse> => {
      const id = nextId++;
      return new Promise<CdpResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as CdpResponse;
        if (typeof msg.id !== "number") return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? "CDP command failed"));
        } else {
          entry.resolve(msg);
        }
      } catch {
        // Ignore unrelated malformed frames.
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`CDP connection timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        ws.addEventListener("open", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        });
        ws.addEventListener("error", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to connect to CDP endpoint ${wsUrl}`));
        });
        ws.addEventListener("close", () => {
          rejectAll(new Error("CDP WebSocket closed unexpectedly"));
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`CDP WebSocket closed before open: ${wsUrl}`));
          }
        });
      });

      const metric = this.options.metric ?? "js_heap_used_bytes";
      if (metric === "ipc_latency_ms") {
        const expression = this.options.ipcExpression ?? "1 + 1";
        const start = performance.now();
        const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        const elapsed = performance.now() - start;
        if (res.result?.exceptionDetails) {
          throw new Error(`CDP IPC probe threw: ${res.result.exceptionDetails.text ?? "exception"}`);
        }
        return {
          name: "ipc_latency_ms",
          value: Number(elapsed.toFixed(3)),
          unit: "ms",
          improved: false,
          deltaPercent: 0,
        };
      }

      await send("Performance.enable");
      const res = await send("Performance.getMetrics");
      const heap = res.result?.metrics?.find((m) => m.name === "JSHeapUsedSize")?.value;
      if (typeof heap !== "number" || !Number.isFinite(heap)) {
        throw new Error("CDP Performance.getMetrics did not return JSHeapUsedSize");
      }
      return {
        name: "js_heap_used_bytes",
        value: Math.round(heap),
        unit: "bytes",
        improved: false,
        deltaPercent: 0,
      };
    } finally {
      rejectAll(new Error("CDP collector closed"));
      ws.close();
    }
  }
}
