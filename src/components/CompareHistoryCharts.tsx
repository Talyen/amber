"use client";

import { useEffect, useMemo, useState } from "react";
import { yearlyLinePath } from "@/lib/chart-path";
import { fiscalYearNumber, formatPct } from "@/lib/finance";
import { indexCompareHistory, type CompareCompanyHistory } from "@/lib/compare-history";

type MetricKey = "trueFcfMargin" | "indexedShares" | "indexedRevenue" | "sbcPctRevenue";

const METRIC_TABS: Array<{
  key: MetricKey;
  label: string;
  subtitle: string;
  unit: "%" | "idx";
}> = [
  {
    key: "trueFcfMargin",
    label: "True FCF margin",
    subtitle: "5-year SBC-adjusted Free Cash Flow margin (%)",
    unit: "%",
  },
  {
    key: "indexedShares",
    label: "Share count (indexed)",
    subtitle: "Diluted shares indexed to 100 in each company’s first year with a share count",
    unit: "idx",
  },
  {
    key: "indexedRevenue",
    label: "Revenue (indexed)",
    subtitle: "Annual revenue indexed to 100 in each company’s first year with positive revenue",
    unit: "idx",
  },
  {
    key: "sbcPctRevenue",
    label: "Stock comp / revenue",
    subtitle: "Employee stock-based compensation as % of revenue",
    unit: "%",
  },
];

const SERIES_COLORS = [
  "#d97706", // amber
  "#10b981", // emerald
  "#0ea5e9", // sky
  "#8b5cf6", // violet
  "#f43f5e", // rose
];

interface CompareHistoryChartsProps {
  tickers: string[];
  initialHistory?: CompareCompanyHistory[];
}

export function CompareHistoryCharts({
  tickers,
  initialHistory = [],
}: CompareHistoryChartsProps) {
  const [metric, setMetric] = useState<MetricKey>("trueFcfMargin");
  const [historyState, setHistoryState] = useState<{
    key: string;
    series: CompareCompanyHistory[];
    failed?: boolean;
  }>(() => ({
    key: [...initialHistory.map((h) => h.ticker)].sort().join(","),
    series: initialHistory,
  }));

  const tickerKey = [...tickers].sort().join(",");
  const historyResolved = historyState.key === tickerKey;

  useEffect(() => {
    if (!tickerKey || historyResolved) return;

    const controller = new AbortController();
    fetch(`/api/compare-history?tickers=${encodeURIComponent(tickerKey)}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("Could not load comparison history.");
        const data: { series?: CompareCompanyHistory[] } = await res.json();
        if (!Array.isArray(data?.series)) throw new Error("Invalid comparison history.");
        if (!controller.signal.aborted) {
          setHistoryState({ key: tickerKey, series: data.series });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistoryState({ key: tickerKey, series: [], failed: true });
      });

    return () => controller.abort();
  }, [tickerKey, historyResolved]);

  const series = useMemo(() => {
    if (!historyResolved) return [];
    const byTicker = new Map(historyState.series.map((s) => [s.ticker, s]));
    return tickers
      .map((t) => byTicker.get(t))
      .filter((s): s is CompareCompanyHistory => Boolean(s && s.points.length >= 2));
  }, [historyResolved, historyState.series, tickers]);

  const activeTab = METRIC_TABS.find((t) => t.key === metric) ?? METRIC_TABS[0];

  const chartData = useMemo(() => {
    const data = series.map(({ ticker, points }, idx) => {
      const byYear = new Map<string, CompareCompanyHistory["points"][number]>();
      for (const point of points) {
        const year = fiscalYearNumber(point.fiscalYear);
        const fiscalYear = year === undefined ? point.fiscalYear : `FY${year}`;
        byYear.set(fiscalYear, { ...point, fiscalYear });
      }
      const periods = [...byYear.values()].sort((a, b) => a.fiscalYear.localeCompare(b.fiscalYear));
      const values = metric === "indexedShares" || metric === "indexedRevenue"
        ? indexCompareHistory(periods, metric === "indexedShares" ? "dilutedShares" : "revenue")
        : periods.flatMap(({ fiscalYear, [metric]: value }) => value === null ? [] : [{ fiscalYear, value }]);
      return { ticker, values, color: SERIES_COLORS[idx % SERIES_COLORS.length] };
    }).filter(({ values }) => values.length >= 2);

    const allYears = [...new Set(data.flatMap(({ values }) => values.map((point) => point.fiscalYear)))].sort();
    const years = allYears.map(fiscalYearNumber);
    const positions = years.every(year => year !== undefined)
      ? years.map(year => year - years[0])
      : years.map((_, index) => index);
    const yearIndices = new Map(allYears.map((year, index) => [year, positions[index]]));
    const lines = data.map(({ ticker, color, values }) => {
      const coords = values.map(({ fiscalYear, value }) => ({
        xIdx: yearIndices.get(fiscalYear)!,
        fy: fiscalYear,
        value: Number(value.toFixed(1)),
      }));

      return {
        ticker,
        color,
        coords,
        latestVal: coords[coords.length - 1]?.value ?? null,
        latestFy: coords[coords.length - 1]?.fy ?? null,
      };
    });

    const allVals = lines.flatMap((l) => l.coords.map((c) => c.value));
    const rawMin = allVals.length ? Math.min(...allVals) : 0;
    const rawMax = allVals.length ? Math.max(...allVals) : 100;
    const { min: minY, max: maxY, ticks: yTicks } = niceAxis(rawMin, rawMax);

    return { allYears, positions, lines, minY, maxY, yTicks };
  }, [series, metric]);

  if (tickers.length === 0) return null;

  const width = 680;
  const height = 240;
  const padL = 48;
  const padR = 24;
  const padT = 18;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const xScale = (xIdx: number) =>
    chartData.allYears.length <= 1
      ? padL + plotW / 2
      : padL + (xIdx / chartData.positions[chartData.positions.length - 1]) * plotW;

  const yRange = Math.max(1, chartData.maxY - chartData.minY);
  const yScale = (val: number) => padT + plotH - ((val - chartData.minY) / yRange) * plotH;

  const { yTicks } = chartData;

  const fmtVal = (v: number) =>
    activeTab.unit === "%" ? formatPct(v) : v.toFixed(0);

  return (
    <section className="mt-8 card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Five-year history
          </h2>
        </div>

        <div className="flex flex-wrap gap-1">
          {METRIC_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setMetric(tab.key)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                metric === tab.key
                  ? "bg-[var(--text-primary)] text-[var(--bg)]"
                  : "border border-[var(--border)] bg-[var(--bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {chartData.lines.length === 0 ? (
        <div className="mt-6 flex h-44 items-center justify-center text-xs text-[var(--text-muted)]">
          {!historyResolved
            ? "Loading 5-year historical filings…"
            : historyState.failed
              ? <p role="alert">Could not load historical filings.{" "}
                  <button type="button" className="text-[var(--amber)] underline"
                    onClick={() => setHistoryState({ key: "", series: [] })}>
                    Retry historical filings
                  </button>
                </p>
              : "Insufficient historical data for this metric."}
        </div>
      ) : (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-4 text-xs">
            {chartData.lines.map((line) => (
              <div key={line.ticker} className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: line.color }}
                />
                <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                  {line.ticker}
                </span>
                {line.latestVal !== null && (
                  <span className="font-mono-num text-[var(--text-muted)]">
                    {fmtVal(line.latestVal)}{line.latestFy ? ` in ${line.latestFy}` : ""}
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="mt-3">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              role="img"
              aria-label={`5-year ${activeTab.label} comparison chart`}
              className="h-auto w-full"
            >
              {/* Horizontal gridlines */}
              {yTicks.map((tick) => {
                const y = yScale(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={width - padR}
                      y2={y}
                      stroke="var(--border)"
                      strokeDasharray={tick === 0 || tick === 100 ? "none" : "3 3"}
                      strokeOpacity={tick === 0 || tick === 100 ? 0.9 : 0.6}
                    />
                    <text
                      x={padL - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      className="fill-[var(--text-muted)] font-mono-num text-2xs"
                    >
                      {`${tick < 0 ? "−" : ""}${Math.abs(tick)}${activeTab.unit === "%" ? "%" : ""}`}
                    </text>
                  </g>
                );
              })}

              {/* X-axis fiscal year labels */}
              {chartData.allYears.map((fy, idx) => (
                <text
                  key={fy}
                  x={xScale(chartData.positions[idx])}
                  y={height - 8}
                  textAnchor="middle"
                  className="fill-[var(--text-muted)] font-mono-num text-2xs"
                >
                  {fy}
                </text>
              ))}

              {/* Company polylines & dots */}
              {chartData.lines.map((line) => {
                const pathD = yearlyLinePath(
                  line.coords.map((c) => ({ year: c.xIdx, x: xScale(c.xIdx), y: yScale(c.value) })),
                );
                return (
                  <g key={line.ticker}>
                    <path
                      d={pathD}
                      fill="none"
                      stroke={line.color}
                      strokeWidth="2.25"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    {line.coords.map((c) => (
                      <circle
                        key={`${line.ticker}-${c.fy}`}
                        cx={xScale(c.xIdx)}
                        cy={yScale(c.value)}
                        r="3.25"
                        fill={line.color}
                      >
                        <title>{`${line.ticker} ${c.fy}: ${fmtVal(c.value)}`}</title>
                      </circle>
                    ))}
                  </g>
                );
              })}
            </svg>
          </div>
        </>
      )}
    </section>
  );
}

/** Round axis bounds and evenly spaced ticks (steps of 1, 2, 2.5 or 5 times a power of ten) that include zero when the data crosses it. */
function niceAxis(rawMin: number, rawMax: number, target = 4): { min: number; max: number; ticks: number[] } {
  const span = Math.max(1, rawMax - rawMin);
  const rough = span / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((candidate) => candidate >= rough) ?? 10 * power;
  let min = Math.floor(rawMin / step) * step;
  let max = Math.ceil(rawMax / step) * step;
  if (min === rawMin) min -= step;
  if (max === rawMax) max += step;
  const ticks: number[] = [];
  for (let tick = min; tick <= max + step / 2; tick += step) ticks.push(Number(tick.toFixed(6)));
  return { min, max, ticks };
}
