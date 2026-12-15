import { useState } from "react";
import { annualGrowth, type TrendPoint } from "@/lib/financial-trends";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";

type Metric = Exclude<keyof TrendPoint, "year" | "trueMargin" | "roic">;
const titles = {
  revenue: "Revenue", eps: "Earnings per share", fcf: "FCF per share",
  margin: "Operating margin", book: "Book value / share", netMargin: "Net margin",
};
function display(metric: Metric, n: number | null) {
  if (n == null) return "N/A";
  if (metric === "revenue") return formatCurrencyCompact(n);
  if (metric === "margin" || metric === "netMargin") return formatPct(n);
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
}

export function FinancialTrajectory({ points, equityOnly }: { points: TrendPoint[]; equityOnly: boolean }) {
  const [picked, setPicked] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const active = hovered ?? picked ?? points.length - 1;
  const pick = (i: number) => setPicked(i === points.length - 1 ? null : i);
  if (points.length < 2) return null;
  const metrics: Metric[] = equityOnly ? ["revenue", "eps", "book", "netMargin"] : ["revenue", "eps", "fcf", "margin"];
  return (
    <section aria-label="Financial trajectory" className="card overflow-hidden">
      <div className="flex items-baseline justify-between gap-2 px-4 py-3 sm:px-5">
        <h2 className="text-base font-semibold">Financial trajectory</h2>
        <span className="font-mono-num text-xs text-[var(--text-muted)]">FY{points[active].year}</span>
      </div>
      <div onPointerLeave={() => setHovered(null)} className="grid grid-cols-2 gap-px border-t border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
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
              <h3 className="text-xs font-medium text-[var(--text-secondary)]" title={key === "eps" ? "Net income divided by diluted shares" : key === "fcf" ? "Operating cash flow less capital spending, before stock compensation" : undefined}>{titles[key]}</h3>
              <div className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{display(key, now)}</div>
              <div className="text-xs text-[var(--text-secondary)]">
                {direction == null ? (now == null ? "Unavailable" : "No prior year") :
                  direction === 0 ? "Unchanged" : margin
                    ? `${direction > 0 ? "+" : ""}${direction.toFixed(1)} pts YoY`
                    : previous != null && previous > 0 && now != null && now >= 0
                      ? `${formatPct(direction / previous * 100, true)} YoY`
                      : `${direction > 0 ? "Up" : "Down"} ${display(key, Math.abs(direction))} YoY`}
              </div>
              <svg className="my-2 w-full" viewBox="0 0 160 96" role="group"
                aria-label={titles[key] + ". " + points.map((p,i) => p.year + " " + display(key, series[i])).join(", ")}>
                <line x1="0" x2="160" y1={y(0)} y2={y(0)} stroke="var(--border-strong)" />
                {series.map((v, i) => (
                  <g key={points[i].year} className="cursor-pointer outline-none [&:focus-visible>rect:first-of-type]:fill-[var(--surface-subtle)]"
                    role={key === metrics[0] ? "button" : undefined} aria-hidden={key === metrics[0] ? undefined : true} tabIndex={key === metrics[0] ? 0 : -1} aria-pressed={active === i} aria-label={`Show FY${points[i].year}`}
                    onPointerEnter={() => setHovered(i)} onClick={() => pick(i)} onFocus={() => pick(i)}
                    onKeyDown={e => {
                      const next = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : null;
                      if (next == null || next < 0 || next >= points.length) return;
                      e.preventDefault();
                      ((e.currentTarget.parentNode as Element).children[next + 1] as SVGGElement).focus();
                    }}>
                    <title>{`${points[i].year}, ${display(key, v)}`}</title>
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
                {margin ? first != null && last != null ? `${last > first ? "+" : ""}${(last-first).toFixed(1)} pts` : "N/A" : formatPct(rate, true)}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
