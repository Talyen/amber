"use client";

import { useMemo, useState } from "react";
import {
  type CompanySnapshot,
  type ComputedAnnual,
  formatPct,
  isFinancialInstitution, formatSharePrice } from "@/lib/finance";
import { indexPriceAndFundamentals } from "@/lib/price-fundamentals";

interface PriceVsFundamentalsChartProps {
  company: CompanySnapshot;
  series: ComputedAnnual[];
}

export function PriceVsFundamentalsChart({
  company,
  series,
}: PriceVsFundamentalsChartProps) {
  const chart = useMemo(() => indexPriceAndFundamentals(company, series, !isFinancialInstitution(company)), [company, series]);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  if (!chart) return null;

  const { indexed, fundLabel } = chart;
  const activeIndex = hoveredIdx !== null && indexed[hoveredIdx] ? hoveredIdx : indexed.length - 1;
  const active = indexed[activeIndex];
  const last = indexed[indexed.length - 1];
  const priceChangePct = last.priceIdx - 100;
  const fundChangePct = last.fundIdx - 100;
  const multipleRatio = last.fundIdx > 0 ? last.priceIdx / last.fundIdx : null;

  const verdict =
    multipleRatio === null
      ? {
          badge: "Multiple unavailable",
          detail: `The latest ${fundLabel} is zero or negative, so a valuation multiple cannot be compared with ${indexed[0].fiscalYear}.`,
          tone: "text-[var(--text-primary)] bg-[var(--surface-subtle)] ring-[var(--border)]",
        }
      : multipleRatio > 1.25
        ? {
            badge: "Multiple expanded",
            detail: `The price multiple for ${fundLabel} is ${formatPct((multipleRatio - 1) * 100, false, 0)} higher than in ${indexed[0].fiscalYear}.`,
            tone: "text-[var(--amber)] bg-[var(--amber-soft)] ring-[var(--amber-border)]",
          }
        : multipleRatio < 0.8
          ? {
              badge: "Multiple compressed",
              detail: `The price multiple for ${fundLabel} is ${formatPct((1 - multipleRatio) * 100, false, 0)} lower than in ${indexed[0].fiscalYear}.`,
              tone: "text-[var(--positive)] bg-[var(--surface-subtle)] ring-[var(--border-strong)]",
            }
          : {
              badge: "Tracking fundamentals",
              detail: `Share price (${formatPct(priceChangePct, true, 0)}) has largely tracked ${fundLabel} (${formatPct(fundChangePct, true, 0)}) since ${indexed[0].fiscalYear}.`,
              tone: "text-[var(--text-primary)] bg-[var(--surface-subtle)] ring-[var(--border)]",
            };

  // Precision SVG coordinates
  const W = 760;
  const H = 230;
  const padL = 52;
  const padR = 24;
  const padT = 20;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const allVals = indexed.flatMap((d) => [d.priceIdx, d.fundIdx]);
  const maxVal = Math.max(...allVals) * 1.1;
  const lowest = Math.min(...allVals);
  const minVal = lowest - Math.abs(lowest) * 0.1;
  const range = Math.max(1, maxVal - minVal);

  // Label the axis as change since the base year, on a round step, instead of raw index points.
  const headroom = maxVal - 100;
  const axisStep = headroom > 200 ? 100 : headroom > 80 ? 50 : 25;
  const topTick = headroom >= axisStep ? 100 + Math.floor(headroom / axisStep) * axisStep : null;

  const xFor = (i: number) =>
    padL + (i / Math.max(1, indexed.length - 1)) * plotW;
  const yFor = (v: number) => padT + ((maxVal - v) / range) * plotH;

  const pricePath = indexed
    .map((d, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(d.priceIdx).toFixed(1)}`)
    .join(" ");
  const fundPath = indexed
    .map((d, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(d.fundIdx).toFixed(1)}`)
    .join(" ");

  return (
    <section className="card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
            Price vs. {fundLabel}
          </h3>
          <p className="mt-0.5 text-2xs text-[var(--text-muted)]">Change since {indexed[0].fiscalYear}</p>
        </div>

        <span
          title={verdict.detail}
          className={`inline-flex rounded-full px-2.5 py-1 text-2xs font-semibold ring-1 ring-inset ${verdict.tone}`}
        >
          {verdict.badge}
        </span>
      </div>

      {/* Live Hover Readout */}
      <div className="mt-5 grid grid-cols-3 gap-6 text-xs">
        <div>
          <div className="text-2xs text-[var(--text-muted)]">Period</div>
          <div className="font-mono-num font-semibold text-[var(--text-primary)]">
            {active.fiscalYear}
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs text-[var(--text-muted)]">
            <span className="h-0.5 w-2.5 bg-[var(--amber)]" />
            Share price
          </div>
          <div className="font-mono-num font-semibold text-[var(--amber)]">
            {formatSharePrice(active.price)}{" "}
            <span className="text-2xs font-normal text-[var(--text-muted)]">
              ({formatPct(active.priceIdx - 100, true, 0)})
            </span>
          </div>
        </div>
        <div>
          <div className="flex items-center gap-1.5 text-2xs text-[var(--text-muted)]">
            <span className="h-0.5 w-2.5 bg-[var(--text-primary)]" />
            {fundLabel}
          </div>
          <div className="font-mono-num font-semibold text-[var(--text-primary)]">
            {formatSharePrice(active.fundVal)}{" "}
            <span className="text-2xs font-normal text-[var(--text-muted)]">
              ({formatPct(active.fundIdx - 100, true, 0)})
            </span>
          </div>
        </div>
      </div>

      {/* Dual-Line SVG */}
      <div className="mt-3 w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full select-none"
          role="img"
          aria-label={`${company.ticker} Share Price vs ${fundLabel} indexed chart`}
        >
          {/* Baseline 100 line */}
          <line
            x1={padL}
            y1={yFor(100)}
            x2={W - padR}
            y2={yFor(100)}
            stroke="var(--border-strong)"
            strokeDasharray="3 3"
          />
          <text
            x={padL - 8}
            y={yFor(100) + 3.5}
            textAnchor="end"
            className="font-mono-num fill-[var(--text-muted)] text-2xs"
          >
            0%
          </text>
          {topTick !== null && (
            <g>
              <line
                x1={padL}
                y1={yFor(topTick)}
                x2={W - padR}
                y2={yFor(topTick)}
                stroke="var(--border)"
                strokeDasharray="3 3"
                strokeOpacity={0.6}
              />
              <text
                x={padL - 8}
                y={yFor(topTick) + 3.5}
                textAnchor="end"
                className="font-mono-num fill-[var(--text-muted)] text-2xs"
              >
                {formatPct(topTick - 100, true, 0)}
              </text>
            </g>
          )}

          {/* Lines */}
          <path
            d={fundPath}
            fill="none"
            stroke="var(--text-primary)"
            strokeWidth={2}
            strokeOpacity={0.7}
          />
          <path
            d={pricePath}
            fill="none"
            stroke="var(--amber)"
            strokeWidth={2.25}
          />

          {/* Interactive points */}
          {indexed.map((d, i) => {
            const cx = xFor(i);
            const isActive = i === activeIndex;
            return (
              <g
                key={d.fiscalYear}
                onMouseEnter={() => setHoveredIdx(i)}
                onFocus={() => setHoveredIdx(i)}
                tabIndex={0}
                className="cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--amber)]"
                aria-label={`${d.fiscalYear}: share price ${formatPct(d.priceIdx - 100, true, 0)}, ${fundLabel} ${formatPct(d.fundIdx - 100, true, 0)}`}
              >
                <rect
                  x={cx - 28}
                  y={padT}
                  width={56}
                  height={plotH}
                  fill="transparent"
                />
                {isActive && (
                  <line
                    x1={cx}
                    y1={padT}
                    x2={cx}
                    y2={padT + plotH}
                    stroke="var(--border-strong)"
                    strokeWidth={1}
                  />
                )}
                <circle
                  cx={cx}
                  cy={yFor(d.fundIdx)}
                  r={isActive ? 4.5 : 3}
                  fill="var(--surface)"
                  stroke="var(--text-primary)"
                  strokeWidth={1.75}
                />
                <circle
                  cx={cx}
                  cy={yFor(d.priceIdx)}
                  r={isActive ? 4.5 : 3}
                  fill="var(--amber)"
                  stroke="var(--surface)"
                  strokeWidth={1.5}
                />
                <text
                  x={cx}
                  y={H - 8}
                  textAnchor="middle"
                  className={`font-mono-num text-2xs ${
                    isActive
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

    </section>
  );
}
