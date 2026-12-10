// Library: the two SVG charts every widget shares (Step 19 refactor; they
// used to live inside SalesChart). Used by the SalesChart widget and by the
// dashboard's chart panel, so both look and behave the same.
//
// - Only the values passed in are drawn; bar heights follow the data.
// - A value marked `estimate` (a forecast) is drawn hatched and labelled
//   "(est.)", so a projection can never be mistaken for a real sale.
// - Each chart is an <svg role="img"> whose aria-label lists every value, and
//   every label is a React TEXT node (database text is never HTML).
import { formatCompact, formatMoney } from "../shared/format";

export type Bar = {
  label: string;
  value: number;
  /** false when the source value was not a valid number (drawn as 0, never invented). */
  valid?: boolean;
  /** true for projected values (forecast). */
  estimate?: boolean;
  /** Extra words for the hover title, e.g. "3 orders, 9 units". */
  detail?: string;
};

export type ValueFormat = "money" | "count" | "percent";

export function formatValue(value: number | null, format: ValueFormat): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (format === "money") return formatMoney(value);
  if (format === "percent") return `${value}%`;
  return new Intl.NumberFormat("en-US").format(value);
}

/** "Feb 2025: PKR 2,500.50; ..." for the chart's accessible label. */
export function describeBars(bars: Bar[], format: ValueFormat = "money"): string {
  return bars
    .map((b) => `${b.label}: ${b.valid === false ? "not available" : formatValue(b.value, format)}${b.estimate ? " (estimate)" : ""}`)
    .join("; ");
}

const tip = (bar: Bar, format: ValueFormat) =>
  `${bar.label}: ${formatValue(bar.value, format)}${bar.estimate ? " (estimate)" : ""}${bar.detail ? `, ${bar.detail}` : ""}`;

/** Vertical columns, for a series in time order (months). */
export function ColumnChart({ bars, caption = "Revenue by month.", format = "money" }: { bars: Bar[]; caption?: string; format?: ValueFormat }) {
  const max = Math.max(1, ...bars.map((b) => b.value));
  const width = Math.max(320, bars.length * 44);
  const height = 200;
  const top = 18;
  const bottom = 28;
  const plot = height - top - bottom;
  const step = width / Math.max(1, bars.length);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`${caption} ${describeBars(bars, format)}`}>
      <line className="axis" x1={0} x2={width} y1={top + plot} y2={top + plot} />
      {bars.map((bar, i) => {
        const h = (bar.value / max) * plot;
        const x = i * step + step * 0.18;
        const w = step * 0.64;
        return (
          <g key={`${bar.label}-${i}`}>
            <title>{tip(bar, format)}</title>
            <rect className={bar.estimate ? "bar estimate" : "bar"} x={x} y={top + plot - h} width={w} height={Math.max(h, 0)} rx={3} />
            <text className="val" x={x + w / 2} y={top + plot - h - 4} textAnchor="middle">
              {formatCompact(bar.value)}
              {bar.estimate ? "*" : ""}
            </text>
            <text x={x + w / 2} y={height - 10} textAnchor="middle">
              {bar.label.split(" ")[0]}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/** Horizontal bars, for a ranking (products, customers). */
export function BarChart({ bars, caption = "Revenue ranking.", format = "money" }: { bars: Bar[]; caption?: string; format?: ValueFormat }) {
  const max = Math.max(1, ...bars.map((b) => b.value));
  const row = 26;
  const labelW = 150;
  const width = 560;
  const barMax = width - labelW - 90;
  const height = bars.length * row + 6;
  const clip = (s: string) => (s.length > 22 ? `${s.slice(0, 21)}…` : s);
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`${caption} ${describeBars(bars, format)}`}>
      {bars.map((bar, i) => {
        const y = i * row + 4;
        const w = (bar.value / max) * barMax;
        return (
          <g key={`${bar.label}-${i}`}>
            <title>{tip(bar, format)}</title>
            <text x={labelW - 8} y={y + 14} textAnchor="end">
              {clip(bar.label)}
            </text>
            <rect className={bar.estimate ? "bar estimate" : "bar"} x={labelW} y={y} width={Math.max(w, 0)} height={row - 8} rx={3} />
            <text className="val" x={labelW + Math.max(w, 0) + 6} y={y + 14}>
              {formatCompact(bar.value)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
