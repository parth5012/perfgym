import type { ComponentMetric, MetricCollector, MetricResult } from "../../../../core/src/index.js";

/**
 * Browser init script injected before page scripts run.
 * - For standard React `<Profiler id="Name" onRender={window.__PERFGYM_ON_RENDER__}>`,
 *   argument 7 (React's deprecated `interactions` Set) is ignored so it is never
 *   stringified into a bogus `selector: "[object Set]"`.
 * - To bind a CSS selector for strict `options.selector` filtering, wire
 *   `<Profiler id="Name" onRender={window.__PERFGYM_ON_RENDER_FOR__("#chart")}>`.
 */
export const REACT_PROFILER_INIT_SCRIPT = `(() => {
  const entries = (window.__PERFGYM_REACT_PROFILER__ = window.__PERFGYM_REACT_PROFILER__ || []);
  const record = (selector, id, phase, actualDuration, baseDuration) => {
    const wasted = phase === "update" && baseDuration > 0 && actualDuration >= baseDuration * 0.8 ? 1 : 0;
    entries.push({
      name: String(id),
      ...(typeof selector === "string" && selector.length > 0 ? { selector } : {}),
      renderDurationMs: Number(actualDuration),
      phase: phase === "mount" ? "mount" : "update",
      wastedRenders: wasted,
    });
  };
  window.__PERFGYM_ON_RENDER__ = (id, phase, actualDuration, baseDuration, _startTime, _commitTime, maybeSelector) => {
    record(typeof maybeSelector === "string" ? maybeSelector : undefined, id, phase, actualDuration, baseDuration);
  };
  window.__PERFGYM_ON_RENDER_FOR__ = (selector) => (id, phase, actualDuration, baseDuration) => {
    record(selector, id, phase, actualDuration, baseDuration);
  };
})();`;

export interface ReactProfilerOptions {
  /** URL of the running React app (or local file:// / http:// test page). */
  url?: string;
  /** Optional CSS selector to wait for and filter captured entries against. */
  selector?: string;
  /** Optional component id filter. */
  componentName?: string;
  /** Primary metric surfaced by `collect()`. Defaults to `render_duration_ms`. */
  metric?: "render_duration_ms" | "wasted_renders" | "phase_count";
  /** Optional Chromium binary path (falls back to PLAYWRIGHT_EXECUTABLE_PATH). */
  executablePath?: string;
  /** Navigation wait condition. Defaults to `load`. */
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  /** Optional interaction callback run after load to trigger update renders. */
  action?: (page: {
    click: (selector: string) => Promise<unknown>;
    waitForTimeout: (ms: number) => Promise<unknown>;
    evaluate: <R>(fn: () => R | Promise<R>) => Promise<R>;
  }) => Promise<void>;
  /** Navigation/selector timeout in ms. Defaults to 15000. */
  timeoutMs?: number;
}

interface RawProfilerEntry {
  name?: unknown;
  selector?: unknown;
  renderDurationMs?: unknown;
  phase?: unknown;
  wastedRenders?: unknown;
}

function aggregateMetrics(raw: RawProfilerEntry[], options: ReactProfilerOptions): ComponentMetric[] {
  const byKey = new Map<string, { metric: ComponentMetric; count: number; maxDuration: number }>();

  for (const entry of raw) {
    const name = typeof entry.name === "string" ? entry.name : "";
    if (!name) continue;
    if (options.componentName && name !== options.componentName) continue;
    const selector = typeof entry.selector === "string" ? entry.selector : undefined;
    if (options.selector && selector !== options.selector) continue;

    const phase = entry.phase === "mount" ? "mount" : "update";
    const duration =
      typeof entry.renderDurationMs === "number" && Number.isFinite(entry.renderDurationMs)
        ? entry.renderDurationMs
        : Number.NaN;
    const wasted =
      typeof entry.wastedRenders === "number" && Number.isFinite(entry.wastedRenders)
        ? entry.wastedRenders
        : 0;

    const key = `${name}\0${selector ?? ""}\0${phase}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        metric: {
          name,
          ...(selector !== undefined ? { selector } : {}),
          renderDurationMs: duration,
          phase,
          wastedRenders: wasted,
          phaseCount: 1,
        },
        count: 1,
        maxDuration: Number.isFinite(duration) ? duration : Number.NaN,
      });
    } else {
      existing.count += 1;
      existing.metric.phaseCount = existing.count;
      existing.metric.wastedRenders += wasted;
      if (Number.isFinite(duration)) {
        existing.maxDuration = Number.isFinite(existing.maxDuration)
          ? Math.max(existing.maxDuration, duration)
          : duration;
        existing.metric.renderDurationMs = existing.maxDuration;
      }
    }
  }

  return [...byKey.values()].map((v) => v.metric);
}

/**
 * Playwright-driven React Profiler collector (Map 15, #94).
 *
 * Gracefully hints to install `playwright` if absent. Launches headless
 * Chromium, injects `REACT_PROFILER_INIT_SCRIPT`, optionally runs `action`
 * to exercise update phases, and aggregates captured profiler entries into
 * `ComponentMetric[]` and a primary `MetricResult`.
 */
export class ReactProfilerCollector implements MetricCollector {
  readonly name = "react-profiler";

  constructor(private readonly options: ReactProfilerOptions = {}) {}

  async collectComponentMetrics(): Promise<ComponentMetric[]> {
    let playwright: {
      chromium: {
        launch: (opts: { headless: boolean; executablePath?: string; args?: string[] }) => Promise<{
          newContext: () => Promise<{
            addInitScript: (script: string) => Promise<void>;
            newPage: () => Promise<{
              goto: (url: string, opts: { waitUntil: string; timeout: number }) => Promise<unknown>;
              waitForSelector: (selector: string, opts: { timeout: number }) => Promise<unknown>;
              click: (selector: string) => Promise<unknown>;
              waitForTimeout: (ms: number) => Promise<unknown>;
              evaluate: <R>(fn: () => R | Promise<R>) => Promise<R>;
            }>;
            close: () => Promise<void>;
          }>;
          close: () => Promise<void>;
        }>;
      };
    };

    try {
      playwright = (await import("playwright" as string)) as typeof playwright;
    } catch {
      throw new Error(
        "ReactProfilerCollector requires playwright; install it to enable component monitoring",
      );
    }

    if (!this.options.url) {
      throw new Error("ReactProfilerCollector requires options.url to navigate to the target app");
    }

    const executablePath = this.options.executablePath ?? process.env.PLAYWRIGHT_EXECUTABLE_PATH;
    const timeoutMs = this.options.timeoutMs ?? 15000;
    const browser = await playwright.chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-gpu"],
    });

    try {
      const context = await browser.newContext();
      try {
        await context.addInitScript(REACT_PROFILER_INIT_SCRIPT);
        const page = await context.newPage();
        await page.goto(this.options.url, {
          waitUntil: this.options.waitUntil ?? "load",
          timeout: timeoutMs,
        });
        if (this.options.selector) {
          await page.waitForSelector(this.options.selector, { timeout: timeoutMs });
        }
        if (this.options.action) {
          await this.options.action(page);
        }
        const entries = await page.evaluate(() => {
          const w = globalThis as unknown as { __PERFGYM_REACT_PROFILER__?: RawProfilerEntry[] };
          return Array.isArray(w.__PERFGYM_REACT_PROFILER__) ? w.__PERFGYM_REACT_PROFILER__ : [];
        });
        return aggregateMetrics(entries, this.options);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }

  async collect(): Promise<MetricResult> {
    const metrics = await this.collectComponentMetrics();
    if (metrics.length === 0) {
      throw new Error(
        this.options.selector
          ? `No React Profiler entries captured for selector "${this.options.selector}"; wire <Profiler onRender={window.__PERFGYM_ON_RENDER_FOR__("${this.options.selector}")}>`
          : "No React Profiler entries captured; wire <Profiler onRender={window.__PERFGYM_ON_RENDER__}>",
      );
    }
    const kind = this.options.metric ?? "render_duration_ms";
    let value: number;
    if (kind === "render_duration_ms") {
      const finiteDurations = metrics
        .map((m) => m.renderDurationMs)
        .filter((d) => Number.isFinite(d));
      if (finiteDurations.length === 0) {
        throw new Error("Captured React Profiler entries had no finite renderDurationMs values");
      }
      value = finiteDurations.reduce((max, d) => (d > max ? d : max));
    } else {
      value = metrics.reduce(
        (acc, m) => acc + (kind === "wasted_renders" ? m.wastedRenders : (m.phaseCount ?? 1)),
        0,
      );
    }

    return {
      name: kind,
      value,
      unit: kind === "render_duration_ms" ? "ms" : "count",
      improved: false,
      deltaPercent: 0,
    };
  }
}
