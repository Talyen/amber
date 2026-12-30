import { yearlyLinePath } from "@/lib/chart-path";
import { fiscalRoic } from "@/lib/financial-trends";
import { Minus, Shield, TrendingDown, TrendingUp } from "lucide-react";
import {
  type CompanySnapshot,
  type ComputedAnnual,
  computeBalanceSheetHealth,
  formatCurrencyCompact,
  fiscalYearNumber,
  formatPct,
  isFinancialInstitution,
} from "@/lib/finance";

interface MoatQualityCardProps {
  company: CompanySnapshot;
  series: ComputedAnnual[];
  wacc: number;
}

interface MoatTrendPoint {
  fiscalYear: string;
  grossMargin: number | null;
  opMargin: number | null;
  roic: number | null;
}

export function MoatQualityCard({ company, series, wacc }: MoatQualityCardProps) {
  const fyOnly = series.filter((s) => s.fiscalYear !== "TTM");

  const trendPoints: MoatTrendPoint[] = fyOnly.map((s) => {
    const grossMargin =
      typeof s.grossProfit === "number" && s.revenue > 0
        ? (s.grossProfit / s.revenue) * 100
        : null;
    const opMargin =
      typeof s.operatingIncome === "number" && s.revenue > 0
        ? (s.operatingIncome / s.revenue) * 100
        : null;
    const roic = fiscalRoic(s);
    return { fiscalYear: s.fiscalYear, grossMargin, opMargin, roic };
  }).filter((p) => p.grossMargin !== null || p.opMargin !== null || p.roic !== null);

  const gpSeries = trendPoints.filter((p) => p.grossMargin !== null);
  const opSeries = trendPoints.filter((p) => p.opMargin !== null);
  const roicSeries = trendPoints.filter((p) => p.roic !== null);

  if (gpSeries.length === 0 && opSeries.length === 0 && roicSeries.length === 0) {
    return null;
  }

  const latestGm =
    gpSeries.length > 0 ? gpSeries[gpSeries.length - 1].grossMargin! : null;
  const firstGm = gpSeries.length >= 2 ? gpSeries[0].grossMargin! : null;
  const gmBpsChange =
    latestGm !== null && firstGm !== null
      ? Math.round((latestGm - firstGm) * 100)
      : null;

  const latestOp =
    opSeries.length > 0 ? opSeries[opSeries.length - 1].opMargin! : null;
  const firstOp = opSeries.length >= 2 ? opSeries[0].opMargin! : null;
  const opBpsChange =
    latestOp !== null && firstOp !== null
      ? Math.round((latestOp - firstOp) * 100)
      : null;

  const latestRoic =
    roicSeries.length > 0 ? roicSeries[roicSeries.length - 1].roic! : null;

  const moatVerdict =
    (latestRoic !== null && latestRoic >= 20) ||
    (latestGm !== null && latestGm >= 65)
      ? {
          label: "Wide moat",
          tone: "text-[var(--positive)] bg-[var(--surface-subtle)] ring-[var(--border-strong)]",
        }
      : (latestRoic !== null && latestRoic >= 12) ||
          (latestGm !== null && latestGm >= 40)
        ? {
            label: "Solid",
            tone: "text-[var(--amber)] bg-[var(--amber-soft)] ring-[var(--amber-border)]",
          }
        : {
            label: "Competitive",
            tone: "text-[var(--text-secondary)] bg-[var(--surface-subtle)] ring-[var(--border)]",
          };

  // Build 5-year visual trend SVG when >= 2 fiscal years have metrics
  const hasTrendChart = trendPoints.length >= 2;
  const pad = { top: 18, right: 32, bottom: 26, left: 42 };

  const allVals = trendPoints.flatMap((p) =>
    [p.grossMargin, p.opMargin, p.roic].filter(
      (v): v is number => typeof v === "number"
    )
  );
  const rawMin = Math.min(0, Math.min(...allVals));
  const rawMax = Math.max(20, Math.max(...allVals));
  const rawSpan = rawMax - rawMin;
  // Choose a clean 1/2/5 step yielding ~4-6 ticks so extreme negative margins
  // (e.g. pre-revenue biotechs) never emit hundreds of overlapping gridlines.
  const tickStep = (() => {
    if (rawSpan <= 45) return 10;
    if (rawSpan <= 90) return 20;
    const rough = rawSpan / 5;
    const magnitude = 10 ** Math.floor(Math.log10(rough));
    const residual = rough / magnitude;
    const nice = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10;
    return Math.max(30, nice * magnitude);
  })();
  const minVal = Math.floor(rawMin / tickStep) * tickStep;
  const maxVal = Math.ceil((rawMax + 2) / tickStep) * tickStep;
  const span = Math.max(tickStep, maxVal - minVal);
  const yTicks: number[] = [];
  for (let v = minVal; v <= maxVal; v += tickStep) {
    yTicks.push(v);
  }

  const years = trendPoints.map((p) => fiscalYearNumber(p.fiscalYear));
  const positions = years.every((year) => year !== undefined)
    ? years.map((year) => year - years[0])
    : years.map((_, index) => index);
  const lastPosition = positions[positions.length - 1];

  const geometry = (W: number, H: number) => {
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const xFor = (i: number) =>
    pad.left +
    (lastPosition === 0
      ? plotW / 2
      : (positions[i] / lastPosition) * plotW);
  const yFor = (v: number) => pad.top + plotH - ((v - minVal) / span) * plotH;

  const buildPath = (getter: (p: MoatTrendPoint) => number | null) =>
    yearlyLinePath(trendPoints.flatMap((p, i) => {
      const val = getter(p);
      return val === null ? [] : [{ year: positions[i], x: xFor(i), y: yFor(val) }];
    }));

  const gmPath = buildPath((p) => p.grossMargin);
  const opPath = buildPath((p) => p.opMargin);
  const roicPath = buildPath((p) => p.roic);
  return { plotW, xFor, yFor, gmPath, opPath, roicPath };
  };

  // Two fixed canvases keep 11px labels legible: a wide one for desktop and a narrow one for phones.
  const renderTrendChart = (W: number, H: number, className: string) => {
    const { plotW, xFor, yFor, gmPath, opPath, roicPath } = geometry(W, H);
    return (
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className={`h-auto w-full ${className}`}
            role="img"
            aria-label={`${company.ticker} multi-year gross margin, operating margin, and ROIC trend`}
          >
            {yTicks.map((val) => {
              const y = Number(yFor(val).toFixed(1));
              return (
                <g key={val}>
                  <line
                    x1={pad.left}
                    y1={y}
                    x2={pad.left + plotW}
                    y2={y}
                    stroke="var(--border)"
                    strokeWidth="1"
                  />
                  <text
                    x={pad.left - 8}
                    y={Number((y + 3.5).toFixed(1))}
                    textAnchor="end"
                    fontSize="11"
                    fill="var(--text-muted)"
                    className="font-mono-num"
                  >
                    {Math.round(val)}%
                  </text>
                </g>
              );
            })}

            {gmPath && (
              <path
                d={gmPath}
                fill="none"
                stroke="var(--amber)"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {opPath && (
              <path
                d={opPath}
                fill="none"
                stroke="var(--text-primary)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {roicPath && (
              <path
                d={roicPath}
                fill="none"
                stroke="var(--positive)"
                strokeWidth="2"
                strokeDasharray="4 3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {trendPoints.map((p, i) => {
              const cx = Number(xFor(i).toFixed(1));
              return (
                <g key={p.fiscalYear}>
                  {p.grossMargin !== null && (
                    <circle
                      cx={cx}
                      cy={Number(yFor(p.grossMargin).toFixed(1))}
                      r="3"
                      fill="var(--amber)"
                    />
                  )}
                  {p.opMargin !== null && (
                    <circle
                      cx={cx}
                      cy={Number(yFor(p.opMargin).toFixed(1))}
                      r="3"
                      fill="var(--text-primary)"
                    />
                  )}
                  {p.roic !== null && (
                    <circle
                      cx={cx}
                      cy={Number(yFor(p.roic).toFixed(1))}
                      r="3"
                      fill="var(--positive)"
                    />
                  )}
                  <text
                    x={cx}
                    y={H - 6}
                    textAnchor="middle"
                    fontSize="11"
                    fill="var(--text-muted)"
                    className="font-mono-num"
                  >
                    {p.fiscalYear}
                  </text>
                </g>
              );
            })}
          </svg>
    );
  };
  return (
    <section className="card p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
          Moat &amp; capital efficiency
        </h3>
        <span
          className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-2xs font-semibold ring-1 ring-inset ${moatVerdict.tone}`}
        >
          <Shield className="h-3 w-3" aria-hidden="true" />
          {moatVerdict.label}
        </span>
      </div>

      <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3">
        {latestGm !== null && (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-2xs text-[var(--text-muted)]">
              <span className="h-2 w-2 rounded-full bg-[var(--amber)]" />
              Gross margin ({gpSeries[gpSeries.length - 1].fiscalYear})
            </div>
            <div className="font-mono-num mt-1 text-xl font-semibold text-[var(--text-primary)]">
              {formatPct(latestGm)}
            </div>
            {gmBpsChange !== null && (
              <div
                className={`font-mono-num mt-1 inline-flex items-center gap-1 text-2xs ${
                  gmBpsChange >= 100
                    ? "text-[var(--positive)]"
                    : gmBpsChange <= -100
                      ? "text-[var(--negative)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                {gmBpsChange >= 100 ? (
                  <TrendingUp className="h-3 w-3" aria-hidden="true" />
                ) : gmBpsChange <= -100 ? (
                  <TrendingDown className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Minus className="h-3 w-3" aria-hidden="true" />
                )}
                {gmBpsChange > 0 ? "+" : ""}
                {(gmBpsChange / 100).toFixed(1)} pts vs. {gpSeries[0].fiscalYear}
              </div>
            )}
          </div>
        )}

        {latestOp !== null && (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-2xs text-[var(--text-muted)]">
              <span className="h-2 w-2 rounded-full bg-[var(--text-primary)]" />
              Operating margin ({opSeries[opSeries.length - 1].fiscalYear})
            </div>
            <div className="font-mono-num mt-1 text-xl font-semibold text-[var(--text-primary)]">
              {formatPct(latestOp)}
            </div>
            {opBpsChange !== null && (
              <div
                className={`font-mono-num mt-1 inline-flex items-center gap-1 text-2xs ${
                  opBpsChange >= 100
                    ? "text-[var(--positive)]"
                    : opBpsChange <= -100
                      ? "text-[var(--negative)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                {opBpsChange >= 100 ? (
                  <TrendingUp className="h-3 w-3" aria-hidden="true" />
                ) : opBpsChange <= -100 ? (
                  <TrendingDown className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Minus className="h-3 w-3" aria-hidden="true" />
                )}
                {opBpsChange > 0 ? "+" : ""}
                {(opBpsChange / 100).toFixed(1)} pts vs. {opSeries[0].fiscalYear}
              </div>
            )}
          </div>
        )}

        {latestRoic !== null && (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-2xs text-[var(--text-muted)]">
              <span className="h-2 w-2 rounded-full bg-[var(--positive)]" />
              ROIC ({roicSeries[roicSeries.length - 1].fiscalYear})
            </div>
            <div
              className={`font-mono-num mt-1 text-xl font-semibold ${
                latestRoic >= 18 ? "text-[var(--positive)]" : "text-[var(--text-primary)]"
              }`}
            >
              {formatPct(latestRoic)}
            </div>
          </div>
        )}
      </div>

      {hasTrendChart && (
        <div className="mt-5">
          {renderTrendChart(740, 165, "hidden sm:block")}
          {renderTrendChart(340, 190, "sm:hidden")}
        </div>
      )}

      {!isFinancialInstitution(company) && (() => {
        const latest = series[series.length - 1];
        if (!latest) return null;
        const health = computeBalanceSheetHealth(company, latest, latestRoic, wacc);
        return (
          <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-[var(--border)] pt-5 sm:grid-cols-3">
            <div className="min-w-0">
              <div className="text-2xs text-[var(--text-muted)]">Balance sheet</div>
              <div className="font-mono-num mt-0.5 text-sm font-semibold text-[var(--text-primary)]">
                {health.isNetCash ? (
                  <span className="text-[var(--positive)]">
                    Net Cash {formatCurrencyCompact(Math.abs(health.netDebt))}
                  </span>
                ) : health.netDebtToEbitda !== null ? (
                  <span
                    className={
                      health.netDebtToEbitda > 3.5
                        ? "text-[var(--negative)]"
                        : "text-[var(--text-primary)]"
                    }
                  >
                    {health.netDebtToEbitda.toFixed(1)}× Net Debt/EBITDA
                  </span>
                ) : (
                  <span>Net Debt {formatCurrencyCompact(health.netDebt)}</span>
                )}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-2xs text-[var(--text-muted)]">
                ROIC − WACC spread ({wacc}% WACC)
              </div>
              <div
                className={`font-mono-num mt-0.5 text-sm font-semibold ${
                  health.roicSpreadPct === null
                    ? "text-[var(--text-muted)]"
                    : health.roicSpreadPct >= 5
                      ? "text-[var(--positive)]"
                      : health.roicSpreadPct < 0 ? "text-[var(--negative)]" : "text-[var(--text-primary)]"
                }`}
              >
                {health.roicSpreadPct !== null
                  ? formatPct(health.roicSpreadPct, true)
                  : "N/A"}
              </div>
            </div>

            <div className="min-w-0">
              <div className="text-2xs text-[var(--text-muted)]">
                Cash conversion (True FCF / EBIT)
              </div>
              <div className="font-mono-num mt-0.5 text-sm font-semibold text-[var(--text-primary)]">
                {health.cashConversionPct !== null
                  ? formatPct(health.cashConversionPct)
                  : "N/A"}
              </div>
            </div>
          </div>
        );
      })()}
    </section>
  );
}
