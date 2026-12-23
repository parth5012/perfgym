export interface TrendPoint {
  readonly step: number;
  readonly p50: number;
  readonly p99: number;
}

export interface TrendReportOptions {
  readonly title?: string;
  readonly unit?: string;
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildPolyline(
  points: readonly TrendPoint[],
  accessor: (p: TrendPoint) => number,
  width: number,
  height: number,
  pad: number,
  minVal: number,
  maxVal: number,
): string {
  const plotW = width - pad * 2;
  const plotH = height - pad * 2;
  const valSpan = maxVal - minVal || 1;
  const stepSpan = points.length > 1 ? points.length - 1 : 1;

  return points
    .map((p, idx) => {
      const x = pad + (points.length > 1 ? (idx / stepSpan) * plotW : plotW / 2);
      const y = pad + plotH - ((accessor(p) - minVal) / valSpan) * plotH;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/**
 * Pure self-contained HTML report with inline SVG p50/p99 trend lines over
 * evaluation steps (Map 15, #92). No server, no external assets, no UI framework.
 */
export function renderTrendReportHtml(
  points: readonly TrendPoint[],
  options: TrendReportOptions = {},
): string {
  const title = escapeHtml(options.title ?? "PerfGym Trend Report");
  const unit = escapeHtml(options.unit ?? "ms");
  const valid = points
    .filter((p) => Number.isFinite(p.p50) && Number.isFinite(p.p99))
    .sort((a, b) => a.step - b.step);

  const width = 720;
  const height = 260;
  const pad = 36;

  let chart: string;
  if (valid.length === 0) {
    chart = `<p class="empty">No finite trend samples recorded.</p>`;
  } else {
    let minVal = valid[0].p50;
    let maxVal = valid[0].p99;
    for (const p of valid) {
      if (p.p50 < minVal) minVal = p.p50;
      if (p.p99 < minVal) minVal = p.p99;
      if (p.p50 > maxVal) maxVal = p.p50;
      if (p.p99 > maxVal) maxVal = p.p99;
    }
    const p50Line = buildPolyline(valid, (p) => p.p50, width, height, pad, minVal, maxVal);
    const p99Line = buildPolyline(valid, (p) => p.p99, width, height, pad, minVal, maxVal);
    const stepSpan = valid.length > 1 ? valid.length - 1 : 1;
    const plotW = width - pad * 2;
    const plotH = height - pad * 2;
    const valSpan = maxVal - minVal || 1;
    const circles = valid
      .flatMap((p, idx) => {
        const x = pad + (valid.length > 1 ? (idx / stepSpan) * plotW : plotW / 2);
        const y50 = pad + plotH - ((p.p50 - minVal) / valSpan) * plotH;
        const y99 = pad + plotH - ((p.p99 - minVal) / valSpan) * plotH;
        return [
          `<circle cx="${x.toFixed(1)}" cy="${y50.toFixed(1)}" r="3" fill="#2563eb"><title>Step ${p.step} p50: ${p.p50} ${unit}</title></circle>`,
          `<circle cx="${x.toFixed(1)}" cy="${y99.toFixed(1)}" r="3" fill="#dc2626"><title>Step ${p.step} p99: ${p.p99} ${unit}</title></circle>`,
        ];
      })
      .join("\n      ");

    chart = `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${title} p50 and p99 trend chart">
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${height - pad}" stroke="#94a3b8" stroke-width="1" />
      <line x1="${pad}" y1="${height - pad}" x2="${width - pad}" y2="${height - pad}" stroke="#94a3b8" stroke-width="1" />
      <text x="${pad - 6}" y="${pad + 4}" text-anchor="end" font-size="11" fill="#475569">${maxVal.toFixed(1)}</text>
      <text x="${pad - 6}" y="${height - pad}" text-anchor="end" font-size="11" fill="#475569">${minVal.toFixed(1)}</text>
      <polyline data-series="p50" fill="none" stroke="#2563eb" stroke-width="2" points="${p50Line}" />
      <polyline data-series="p99" fill="none" stroke="#dc2626" stroke-width="2" stroke-dasharray="6,4" points="${p99Line}" />
      ${circles}
    </svg>`;
  }

  const rows = valid
    .map(
      (p) =>
        `<tr><td>${p.step}</td><td>${p.p50.toFixed(2)} ${unit}</td><td>${p.p99.toFixed(2)} ${unit}</td></tr>`,
    )
    .join("\n      ");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; color: #0f172a; }
    .legend { display: flex; gap: 16px; font-size: 13px; margin: 8px 0 16px; }
    .swatch { display: inline-block; width: 12px; height: 3px; vertical-align: middle; margin-right: 6px; }
    table { border-collapse: collapse; margin-top: 16px; font-size: 13px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 12px; text-align: right; }
    th:first-child, td:first-child { text-align: left; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <div class="legend">
    <span><i class="swatch" style="background:#2563eb"></i>p50 (${unit})</span>
    <span><i class="swatch" style="background:#dc2626"></i>p99 (${unit})</span>
  </div>
  ${chart}
  <table>
    <thead><tr><th>Step</th><th>p50</th><th>p99</th></tr></thead>
    <tbody>
      ${rows}
    </tbody>
  </table>
</body>
</html>
`;
}
