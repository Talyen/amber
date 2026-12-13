import { useState } from "react";
import { annualGrowth, type TrendPoint } from "@/lib/financial-trends";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";

type Metric = Exclude<keyof TrendPoint, "year" | "trueMargin" | "roic">;
const titles = {
  revenue: "Revenue", eps: "Earnings per share", fcf: "FCF per share",
  margin: "Operating margin", book: "Book value / share", netMargin: "Net margin",
};
function display(metric: Metric, n: number | null) {
  if (n == null) return "—";
  if (metric === "revenue") return formatCurrencyCompact(n);
  if (metric === "margin" || metric === "netMargin") return formatPct(n);
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
}

export function FinancialTrajectory({ points, equityOnly }: { points: TrendPoint[]; equityOnly: boolean }) {
  const [picked, setPicked] = useState<number | null>(null);
  const active = picked ?? points.length - 1;
  if (points.length < 2) return null;
  const metrics: Metric[] = equityOnly ? ["revenue", "eps", "book", "netMargin"] : ["revenue", "eps", "fcf", "margin"];
  return (
    <section aria-label="Financial trajectory" className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-5">
        <h2 className="text-base font-semibold">Financial trajectory</h2>
        <div className="segmented max-sm:w-full max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1" role="group" aria-label="Highlight fiscal year">
          {points.map(({ year }, i) => (
            <button type="button" key={year} aria-pressed={active === i}
              onClick={() => setPicked(i === points.length - 1 ? null : i)}>
              FY{String(year).slice(-2)}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-px border-y border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        {metrics.map(key => {
          const series = points.map(p => p[key]);
          const numbers = series.filter(n => n != null);
          const high = Math.max(0, ...numbers), low = Math.min(0, ...numbers);
          const y = (v: number) => high === low ? 78 : 6 + (high - v) * 72 / (high - low);
          const first = series[0], last = series.at(-1);
          const previous = series[active - 1], now = series[active];
          const margin = key === "margin" || key === "netMargin";
          const rate = annualGrowth(series);
          const step = 160 / series.length;
          const direction = previous == null || now == null ? null : now - previous;
          return (
            <div key={key} className="min-w-0 bg-[var(--surface)] px-3 py-4 sm:px-5">
              <h3 className="text-xs font-medium text-[var(--text-secondary)]">{titles[key]}</h3>
              <div className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{display(key, now)}</div>
              <div className="text-xs text-[var(--text-secondary)]">
                {direction == null ? (now == null ? "Unavailable" : "No prior year") :
                  direction === 0 ? "Unchanged" : margin
                    ? `${direction > 0 ? "+" : ""}${direction.toFixed(1)} pts YoY`
                    : previous != null && previous > 0 && now != null && now >= 0
                      ? `${formatPct(direction / previous * 100, true)} YoY`
                      : `${direction > 0 ? "Up" : "Down"} ${display(key, Math.abs(direction))} YoY`}
              </div>
              <svg className="my-2 w-full" viewBox="0 0 160 96" role="img"
                aria-label={titles[key] + ". " + points.map((p,i) => p.year + " " + display(key, series[i])).join(", ")}>
                <line x1="0" x2="160" y1={y(0)} y2={y(0)} stroke="var(--border-strong)" />
                {series.map((v, i) => (
                  <g key={points[i].year} className="cursor-pointer" onClick={() => setPicked(i)}>
                    <title>{`${points[i].year} · ${display(key, v)}`}</title>
                    <rect x={step*i} y="0" width={step} height="96" fill="transparent" />
                    {v == null ? <text x={step*(i+.5)} y="45" textAnchor="middle" fill="var(--text-muted)">–</text> :
                      <rect x={step*(i+.18)} width={step*.64} rx="2" y={Math.min(y(0), y(v))}
                        height={Math.abs(y(0)-y(v))} fill={v < 0 ? "var(--negative)" : "var(--amber)"}
                        opacity={active === i ? 1 : .46} />}
                    <text x={step*(i+.5)} y="93" textAnchor="middle" fill={active === i ? "var(--text-primary)" : "var(--text-secondary)"}
                      fontSize="10" fontWeight={active === i ? 700 : 400}>{String(points[i].year).slice(-2)}</text>
                  </g>
                ))}
              </svg>
              <div className="text-xs font-medium tabular-nums text-[var(--text-secondary)]">
                {series.length - 1}Y {margin ? "change" : "CAGR"}{" "}
                {margin ? first != null && last != null ? `${last > first ? "+" : ""}${(last-first).toFixed(1)} pts` : "—" : formatPct(rate, true)}
              </div>
            </div>
          );
        })}
      </div>
      <p className="px-4 py-3 text-xs text-[var(--text-secondary)] sm:px-5">
        FY{points[0].year}–FY{points.at(-1)!.year} · EPS uses net income divided by diluted shares.
        {!equityOnly && " Free cash flow is operating cash flow less capital spending, before deducting stock compensation."}
      </p>
    </section>
  );
}
