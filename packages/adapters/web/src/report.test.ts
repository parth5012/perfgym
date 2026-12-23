import { describe, it, expect } from "vitest";
import { renderTrendReportHtml } from "./report.js";

describe("renderTrendReportHtml", () => {
  it("renders inline SVG p50 and p99 trend polylines and table rows", () => {
    const html = renderTrendReportHtml(
      [
        { step: 1, p50: 100, p99: 140 },
        { step: 2, p50: 85.5, p99: 120.25 },
        { step: 3, p50: 70, p99: 95 },
      ],
      { title: "Checkout Latency", unit: "ms" },
    );

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Checkout Latency");
    expect(html).toContain('data-series="p50"');
    expect(html).toContain('data-series="p99"');
    expect(html).toContain("<td>85.50 ms</td>");
    expect(html).toContain("<td>120.25 ms</td>");
  });

  it("handles empty or non-finite samples without crashing", () => {
    const html = renderTrendReportHtml([
      { step: 1, p50: Number.NaN, p99: 10 },
      { step: 2, p50: 5, p99: Number.POSITIVE_INFINITY },
      { step: Number.NaN, p50: 5, p99: 8 },
    ]);
    expect(html).toContain("No finite trend samples recorded.");
    expect(html).not.toContain("<polyline");
  });

  it("escapes HTML in title and unit", () => {
    const html = renderTrendReportHtml([{ step: 1, p50: 10, p99: 12 }], {
      title: "<script>alert(1)</script>",
      unit: 'ms" onclick="x',
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;");
  });
});
