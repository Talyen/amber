"use client";

import { useMemo, useState } from "react";
import {
  type CompanySnapshot,
  type ComputedAnnual,
  computeQuarterlyMomentum,
  formatCurrencyCompact, formatShareCount,
  formatPct,
} from "@/lib/finance";
import { exportTrueFcfCard } from "@/lib/export-card";
import { TrueFcfWaterfall } from "@/components/TrueFcfWaterfall";
import { ChartShareBar } from "@/components/ChartShareBar";

import { FilingCadenceSelector } from "@/components/FilingCadenceSelector";

interface TrueFcfChartProps {
  company: Pick<CompanySnapshot, "ticker" | "name" | "exchange" | "lastFiling" | "quarterlyFinancials">;
  series: ComputedAnnual[];
  cadence?: "annual" | "quarterly";
  showBridge?: boolean;
  initialCadence?: "annual" | "quarterly";
  onCadenceChange?: (next: "annual" | "quarterly") => void;
}

export function TrueFcfChart({
  company,
  series,
  cadence: controlledCadence,
  showBridge = false,
  initialCadence = "annual",
  onCadenceChange,
}: TrueFcfChartProps) {
  const momentum = useMemo(
    () => computeQuarterlyMomentum(company.quarterlyFinancials ?? []),
    [company.quarterlyFinancials]
  );
  const quarterlySeries = momentum.quarters;

  const [internalCadence, setInternalCadence] = useState(initialCadence);
  const cadence = quarterlySeries.length >= 4 ? controlledCadence ?? internalCadence : "annual";
  const setCadence = (next: "annual" | "quarterly") => {
    setHoveredIdx(null);
    setBridgeYear(null);
    setInternalCadence(next);
    onCadenceChange?.(next);
  };
  const activeSeries = cadence === "quarterly" ? quarterlySeries : series;

  const [selection, setHoveredIdx] = useState<number | null>(null);
  const hoveredIdx = selection ?? activeSeries.length - 1;
  const active =
    activeSeries[Math.min(hoveredIdx, activeSeries.length - 1)] ??
    activeSeries[activeSeries.length - 1];
  const [bridgeYear, setBridgeYear] = useState<string | null>(null);
  const bridgePeriod = activeSeries.find((d) => d.fiscalYear === bridgeYear) ?? activeSeries[activeSeries.length - 1];

  // Precision SVG coordinate space (fixed aspect ratio, zero layout shift)
  const W = 760;
  const H = 280;
  const padL = 64;
  const padR = 54;
  const padT = 22;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const allCashValues = activeSeries.flatMap((d) => [
    d.reportedFcf,
    d.sbc,
    d.trueFcf,
    0,
  ]);
  const maxCash = Math.max(...allCashValues) * 1.14;
  const minCash = Math.min(...allCashValues) * 1.14;
  const cashRange = Math.max(1, maxCash - minCash);

  const yCash = (val: number) =>
    padT + ((maxCash - val) / cashRange) * plotH;
  const zeroY = yCash(0);

  // Diluted shares get their own small chart beneath the cash bars.
  const SH = 72;
  // A year without a reported count is a gap in the line.
  const shareSeries = activeSeries.filter((d) => d.dilutedShares > 0);
  const first = shareSeries[0];
  const last = shareSeries[shareSeries.length - 1];
  const shareValues = shareSeries.map((d) => d.dilutedShares);
  const minShares = Math.min(...shareValues);
  const maxShares = Math.max(...shareValues);
  const shareRange = Math.max(maxShares * 0.02, maxShares - minShares);
  const yShare = (shares: number) =>
    8 + ((maxShares - shares) / shareRange) * (SH - 16);

  const groupW = plotW / activeSeries.length;
  const barW = Math.min(24, (groupW - 36) / 3);
  const barGap = 4;

  const sharePath = activeSeries
    .map((d, i) => {
      const cx = padL + i * groupW + groupW / 2;
      if (!(d.dilutedShares > 0)) return "";
      const cy = yShare(d.dilutedShares);
      return `${activeSeries[i - 1]?.dilutedShares > 0 ? "L" : "M"} ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    })
    .join(" ");

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => minCash + cashRange * t);

  return (
    <>
    <section className="card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            Free cash flow vs. stock comp
          </h2>
        </div>

        <div className="flex items-center gap-2">
          {quarterlySeries.length >= 4 && (
            <FilingCadenceSelector cadence={cadence} quarters={quarterlySeries.length} onChange={setCadence} />
          )}

          <ChartShareBar
            onDeliverCard={(mode) => exportTrueFcfCard(company, activeSeries, mode)}
            embedPath={`/embed/${company.ticker}?chart=true-fcf${cadence === "quarterly" ? "&cadence=quarterly" : ""}`}
            pagePath={`/t/${company.ticker}/sbc${cadence === "quarterly" ? "?cadence=quarterly" : ""}`}
            embedTitle={`${company.ticker} True Free Cash Flow vs. SBC on Amber`}
          />
        </div>
      </div>

      {/* Zero-CLS live readout bar synced to hovered fiscal year */}
      {cadence === "quarterly" && quarterlySeries.length >= 4 && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
          <span className="text-2xs font-semibold text-[var(--text-muted)]">
            Quarterly Momentum
          </span>
          {momentum.latestYoyRevGrowthPct !== null && (
            <span className="text-[var(--text-secondary)]">
              {momentum.latestQuarterLabel} YoY Rev:{" "}
              <strong
                className={`font-mono-num ${
                  momentum.latestYoyRevGrowthPct >= 0
                    ? "text-[var(--positive)]"
                    : "text-[var(--negative)]"
                }`}
              >
                {formatPct(momentum.latestYoyRevGrowthPct, true)}
              </strong>
            </span>
          )}
          {momentum.ttmTrueFcfMarginPct !== null && (
            <span className="text-[var(--text-secondary)]">
              4Q TTM True FCF Margin:{" "}
              <strong className="font-mono-num text-[var(--amber)]">
                {formatPct(momentum.ttmTrueFcfMarginPct)}
              </strong>
            </span>
          )}
          {momentum.qoqShareChangePct !== null && (
            <span className="text-[var(--text-secondary)]">
              QoQ Shares:{" "}
              <strong
                className={`font-mono-num ${
                  momentum.qoqShareChangePct > 0.5
                    ? "text-[var(--negative)]"
                    : momentum.qoqShareChangePct < -0.2
                      ? "text-[var(--positive)]"
                      : "text-[var(--text-primary)]"
                }`}
              >
                {formatPct(momentum.qoqShareChangePct, true, 2)}
              </strong>
            </span>
          )}
        </div>
      )}

      <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-5">
        <div>
          <div className="text-2xs font-medium text-[var(--text-muted)]">
            Period
          </div>
          <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
            {active.fiscalYear}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--text-muted)]">
            <span className="h-2 w-2 rounded-lg bg-[var(--reported)]" />
            Reported FCF
          </div>
          <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
            {formatCurrencyCompact(active.reportedFcf)}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--text-muted)]">
            <span className="h-2 w-2 rounded-lg bg-[var(--sbc)]" />
            SBC Expense
          </div>
          <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--sbc)]">
            {formatCurrencyCompact(active.sbc)}{" "}
            <span className="text-2xs font-normal text-[var(--text-muted)]">
              ({formatPct(active.revenue > 0 ? active.sbcPctRevenue : null)})
            </span>
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--text-muted)]">
            <span className="h-2 w-2 rounded-lg bg-[var(--amber)]" />
            True FCF
          </div>
          <div
            className={`font-mono-num mt-0.5 text-sm font-semibold ${
              active.trueFcf >= 0
                ? "text-[var(--amber)]"
                : "text-[var(--negative)]"
            }`}
          >
            {formatCurrencyCompact(active.trueFcf)}{" "}
            <span className="text-2xs font-normal text-[var(--text-muted)]">
              ({formatPct(active.revenue > 0 ? active.trueFcfMargin : null)})
            </span>
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs font-medium text-[var(--text-muted)]">
            <span className="h-0.5 w-2.5 bg-[var(--text-primary)]" />
            Diluted Shares
          </div>
          <div className="font-mono-num mt-0.5 text-base font-semibold text-[var(--text-primary)]">
            {formatShareCount(active.dilutedShares)}
            {active.yoyShareChangePct !== null && (
              <span
                className={`ml-1 text-2xs font-normal ${
                  active.yoyShareChangePct > 0.5
                    ? "text-[var(--negative)]"
                    : active.yoyShareChangePct < -0.5
                      ? "text-[var(--positive)]"
                      : "text-[var(--text-muted)]"
                }`}
              >
                ({formatPct(active.yoyShareChangePct, true)})
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Precision SVG Chart */}
      <div className="mt-4 w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full select-none"
          role="img"
          aria-label={`${company.ticker} Reported FCF, SBC and True FCF chart`}
        >
          {/* Horizontal grid lines */}
          {ticks.map((val, i) => {
            const y = yCash(val);
            const isZero = Math.abs(val) < cashRange * 0.04;
            return (
              <g key={i}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke={isZero ? "var(--border-strong)" : "var(--border)"}
                  strokeWidth={isZero ? 1.2 : 1}
                  strokeDasharray={isZero ? undefined : "2 3"}
                />
                <text
                  x={padL - 10}
                  y={y + 3.5}
                  textAnchor="end"
                  className="font-mono-num fill-[var(--text-muted)] text-2xs"
                >
                  {formatCurrencyCompact(val)}
                </text>
              </g>
            );
          })}

          {/* Explicit zero line if negative values exist */}
          {minCash < 0 && (
            <line
              x1={padL}
              y1={zeroY}
              x2={W - padR}
              y2={zeroY}
              stroke="var(--border-strong)"
              strokeWidth={1.2}
            />
          )}

          {/* Column hover highlight + grouped bars */}
          {activeSeries.map((d, idx) => {
            const colX = padL + idx * groupW;
            const centerX = colX + groupW / 2;
            const totalW = barW * 3 + barGap * 2;
            const startX = centerX - totalW / 2;
            const isHovered = idx === hoveredIdx;

            const bars = [
              { key: "rep", val: d.reportedFcf, fill: "var(--reported)" },
              { key: "sbc", val: d.sbc, fill: "var(--sbc)" },
              {
                key: "true",
                val: d.trueFcf,
                fill: d.trueFcf >= 0 ? "var(--amber)" : "var(--negative)",
              },
            ];

            return (
              <g
                key={d.fiscalYear}
                onMouseEnter={() => setHoveredIdx(idx)}
                onClick={() => { setHoveredIdx(idx); setBridgeYear(d.fiscalYear); }}
                onFocus={() => { setHoveredIdx(idx); setBridgeYear(d.fiscalYear); }}
                className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--amber)]"
                tabIndex={0}
                aria-label={`${d.fiscalYear}: Reported FCF ${formatCurrencyCompact(d.reportedFcf)}, SBC ${formatCurrencyCompact(d.sbc)}, True FCF ${formatCurrencyCompact(d.trueFcf)}`}
              >
                {/* Hover column backdrop */}
                <rect
                  x={colX + 4}
                  y={padT}
                  width={groupW - 8}
                  height={plotH}
                  rx={6}
                  fill="var(--surface-subtle)"
                  opacity={isHovered ? 0.75 : 0}
                  className="transition-opacity duration-100"
                />

                {bars.map((b, bIdx) => {
                  const bx = startX + bIdx * (barW + barGap);
                  const by = b.val >= 0 ? yCash(b.val) : zeroY;
                  const bh = Math.max(2, Math.abs(yCash(b.val) - zeroY));
                  return (
                    <rect
                      key={b.key}
                      x={bx}
                      y={by}
                      width={barW}
                      height={bh}
                      rx={2.5}
                      fill={b.fill}
                      opacity={isHovered ? 1 : 0.84}
                      className="transition-opacity duration-100"
                    />
                  );
                })}

                {/* X-axis fiscal year */}
                <text
                  x={centerX}
                  y={H - 10}
                  textAnchor="middle"
                  className={`font-mono-num text-2xs ${
                    isHovered
                      ? "fill-[var(--text-primary)] font-semibold"
                      : "fill-[var(--text-muted)]"
                  }`}
                >
                  {d.fiscalYear}
                </text>
              </g>
            );
          })}

        </svg>
      </div>

      {shareSeries.length > 1 && <div className="mt-2 border-t border-[var(--border)] pt-4">
        <div className="flex items-baseline justify-between gap-3 text-xs">
          <span className="text-[var(--text-secondary)]">Diluted shares</span>
          <span className="font-mono-num text-[var(--text-muted)]">
            {formatShareCount(first.dilutedShares)} → <strong className="text-[var(--text-primary)]">{formatShareCount(last.dilutedShares)}</strong>
          </span>
        </div>
        <svg
          viewBox={`0 0 ${W} ${SH}`}
          className="mt-2 h-auto w-full select-none"
          role="img"
          aria-label={`${company.ticker} diluted share count from ${formatShareCount(first.dilutedShares)} to ${formatShareCount(last.dilutedShares)}`}
        >
          <path
            d={sharePath}
            fill="none"
            stroke={last.dilutedShares > first.dilutedShares * 1.01 ? "var(--negative)" : last.dilutedShares < first.dilutedShares * 0.99 ? "var(--positive)" : "var(--text-secondary)"}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {activeSeries.map((d, idx) => d.dilutedShares > 0 && (
            <circle
              key={`pt-${d.fiscalYear}`}
              cx={padL + idx * groupW + groupW / 2}
              cy={yShare(d.dilutedShares)}
              r={idx === hoveredIdx ? 4 : 2.5}
              fill={idx === hoveredIdx ? "var(--text-primary)" : "var(--surface)"}
              stroke="var(--text-secondary)"
              strokeWidth={1.5}
            />
          ))}
        </svg>
      </div>}
    </section>
    {showBridge && (
      <TrueFcfWaterfall
        period={bridgePeriod}
        periods={activeSeries}
        onSelectPeriod={setBridgeYear}
      />
    )}
    </>
  );
}
