"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { ChartShareBar } from "@/components/ChartShareBar";
import { deliverCanvasCard, type CardDeliveryMode, type CardDeliveryResult } from "@/lib/export-card";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";
import { SITE_HOST } from "@/lib/site";

export interface SectorMapPoint {
  ticker: string;
  name: string;
  marketCap: number;
  trueFcfMargin: number | null;
  impliedCagr: number | null;
  sbcPctRevenue: number;
  salesGrowth: number | null;
}

type Metric = "trueFcfMargin" | "impliedCagr" | "sbcPctRevenue" | "salesGrowth";

interface MapView {
  label: string;
  title: string;
  x: Metric;
  y: Metric;
  xAxis: string;
  yAxis: string;
  /** Plot bounds that keep outliers from flattening the rest of the sector. */
  xRange: [number, number];
  yRange: [number, number];
  minimumX: number;
  minimumY: number;
  quadrants: [string, string, string];
  reading: string;
}

const VIEWS = {
  priced: {
    label: "Priced-in",
    title: "True FCF margin vs. priced-in growth",
    x: "impliedCagr", y: "trueFcfMargin",
    xAxis: "Reverse DCF priced-in 10Y revenue growth (%) →", yAxis: "True FCF margin (%) →",
    xRange: [-15, 45], yRange: [-25, 65], minimumX: 20, minimumY: 25,
    quadrants: ["HIGH TRUE FCF, LOWER EXPECTATIONS", "HIGH TRUE FCF, HIGH GROWTH PRICED IN", "LOWER FCF, HIGH EXPECTATIONS"],
    reading: "Top-left = high True FCF, lower expectations",
  },
  growth: {
    label: "Growth vs. SBC",
    title: "Revenue growth vs. stock compensation",
    x: "sbcPctRevenue", y: "salesGrowth",
    xAxis: "Stock compensation / revenue (%) →", yAxis: "Annual revenue growth (%) →",
    xRange: [0, 60], yRange: [-30, 80], minimumX: 10, minimumY: 20,
    quadrants: ["FASTER GROWTH, LESS STOCK COMP", "FASTER GROWTH, MORE STOCK COMP", "SLOWER GROWTH, MORE STOCK COMP"],
    reading: "Top-left = faster growth, less stock compensation",
  },
} satisfies Record<string, MapView>;

type ViewKey = keyof typeof VIEWS;

interface SectorQuadrantChartProps {
  sector: string;
  sectorSlug: string;
  /** Every member by market cap; each view plots the largest 28 with both figures in range. */
  points: SectorMapPoint[];
  medians: Record<Metric, number | null>;
}

function plotted(points: SectorMapPoint[], view: MapView) {
  return points.flatMap((p) => {
    const x = p[view.x], y = p[view.y];
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y) ||
        x < view.xRange[0] || x > view.xRange[1] || y < view.yRange[0] || y > view.yRange[1]) return [];
    return [{ ...p, x, y }];
  }).slice(0, 28);
}

export function SectorQuadrantChart({ sector, sectorSlug, points: members, medians }: SectorQuadrantChartProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const available = (Object.keys(VIEWS) as ViewKey[]).filter((key) => {
    const v = VIEWS[key];
    return plotted(members, v).length >= 4 && medians[v.x] !== null && medians[v.y] !== null;
  });
  const [chosen, setChosen] = useState<ViewKey>("priced");
  const viewKey = available.includes(chosen) ? chosen : available[0];
  if (!viewKey) return null;
  const view: MapView = VIEWS[viewKey];
  const points = plotted(members, view);

  const W = 820;
  const H = 400;
  const pad = { top: 28, right: 36, bottom: 44, left: 56 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.floor(Math.min(...xs, 0) / 5) * 5 - 3;
  const maxX = Math.ceil(Math.max(...xs, view.minimumX) / 5) * 5 + 3;
  const minY = Math.floor(Math.min(...ys, 0) / 5) * 5 - 6;
  const topY = Math.max(...ys, view.minimumY);
  // Headroom grows with the range so the largest bubbles clear the quadrant labels.
  const maxY = Math.ceil(topY / 5) * 5 + Math.max(8, (topY - minY) * 0.18);

  const spanX = Math.max(10, maxX - minX);
  const spanY = Math.max(10, maxY - minY);

  const xFor = (v: number) => pad.left + ((v - minX) / spanX) * plotW;
  const yFor = (v: number) => pad.top + plotH - ((v - minY) / spanY) * plotH;

  const medX = medians[view.x]!;
  const medY = medians[view.y]!;
  const crossX = Math.max(pad.left, Math.min(pad.left + plotW, xFor(medX)));
  const crossY = Math.max(pad.top, Math.min(pad.top + plotH, yFor(medY)));

  const maxCap = Math.max(1, ...points.map((p) => p.marketCap));
  const hoveredItem = hovered ? points.find((p) => p.ticker === hovered) ?? null : null;

  function exportQuadrantPng(mode: CardDeliveryMode): Promise<CardDeliveryResult> {
    const svg = svgRef.current;
    if (!svg) return Promise.resolve("failed");
    const isDark =
      document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);

    const bg = isDark ? "#0B0C0E" : "#FAFAF9";
    const textPrimary = isDark ? "#F2F2F3" : "#151517";
    const textMuted = isDark ? "#9CA0AB" : "#52525B";
    const amber = isDark ? "#E5A03C" : "#B45309";

    const clone = svg.cloneNode(true) as SVGSVGElement;
    const styles = getComputedStyle(document.documentElement);
    const rawSvg = new XMLSerializer()
      .serializeToString(clone)
      .replace(/var\((--[a-z-]+)\)/g, (_, v) => styles.getPropertyValue(v).trim() || amber);

    return new Promise((resolve) => {
      const img = new Image();
      const blob = new Blob([rawSvg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve("failed");
      };
      img.onload = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1600;
        canvas.height = 900;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          URL.revokeObjectURL(url);
          resolve("failed");
          return;
        }
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.fillStyle = amber;
        ctx.font = '600 20px "JetBrains Mono", ui-monospace, monospace';
        ctx.fillText(`SECTOR MAP  /  ${sector.toUpperCase()}`, 64, 68);

        ctx.fillStyle = textPrimary;
        ctx.font = '600 36px "Inter", system-ui, sans-serif';
        ctx.fillText(`${sector}: ${view.title}`, 64, 114);

        ctx.drawImage(img, 40, 140, 1520, 680);

        ctx.fillStyle = textMuted;
        ctx.font = '500 18px "Inter", system-ui, sans-serif';
        ctx.fillText(`Source: SEC EDGAR XBRL. ${view.reading}`, 64, 858);
        ctx.textAlign = "right";
        ctx.fillStyle = amber;
        ctx.font = '700 19px "JetBrains Mono", ui-monospace, monospace';
        ctx.fillText(`${SITE_HOST}/sectors/${sectorSlug}`, 1536, 858);

        const res = await deliverCanvasCard(
          canvas,
          `amber-sector-${sectorSlug}-${viewKey}-quadrant.png`,
          mode
        );
        URL.revokeObjectURL(url);
        resolve(res);
      };
      img.src = url;
    });
  }

  return (
    <section className="mt-6 card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            {sector} 2×2 map: {view.title}
          </h2>
        </div>

        {available.length > 1 && (
          <div className="segmented ml-auto whitespace-nowrap" role="group" aria-label="Map axes">
            {available.map((key) => (
              <button key={key} type="button" aria-pressed={key === viewKey} onClick={() => { setChosen(key); setHovered(null); }}>
                {VIEWS[key].label}
              </button>
            ))}
          </div>
        )}

        <ChartShareBar
          onDeliverCard={(mode) => exportQuadrantPng(mode)}
          pagePath={`/sectors/${sectorSlug}`}
          embedTitle={`${sector} ${view.title} on Amber`}
        />
      </div>

      <div className="mt-4 overflow-x-auto">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full min-w-[600px]"
          role="img"
          aria-label={`${sector} scatter plot of ${view.title}`}
        >
          {/* Plot frame */}
          <rect
            x={pad.left}
            y={pad.top}
            width={plotW}
            height={plotH}
            rx={8}
            fill="var(--bg)"
            stroke="var(--border)"
          />

          {/* Median crosshairs */}
          <line
            x1={crossX}
            y1={pad.top}
            x2={crossX}
            y2={pad.top + plotH}
            stroke="var(--border-strong)"
            strokeDasharray="4 4"
          />
          <line
            x1={pad.left}
            y1={crossY}
            x2={pad.left + plotW}
            y2={crossY}
            stroke="var(--border-strong)"
            strokeDasharray="4 4"
          />

          {/* Quadrant labels */}
          <text x={pad.left + 12} y={pad.top + 18} fontSize="11" fontWeight="600" fill="var(--positive)">
            {view.quadrants[0]}
          </text>
          <text x={pad.left + plotW - 12} y={pad.top + 18} textAnchor="end" fontSize="11" fontWeight="600" fill="var(--amber)">
            {view.quadrants[1]}
          </text>
          <text x={pad.left + plotW - 12} y={pad.top + plotH - 10} textAnchor="end" fontSize="11" fontWeight="600" fill="var(--negative)">
            {view.quadrants[2]}
          </text>

          {/* Axis labels */}
          <text
            x={pad.left + plotW / 2}
            y={H - 10}
            textAnchor="middle"
            fontSize="11"
            fill="var(--text-secondary)"
          >
            {view.xAxis}
          </text>
          <text
            x={16}
            y={pad.top + plotH / 2}
            textAnchor="middle"
            fontSize="11"
            fill="var(--text-secondary)"
            transform={`rotate(-90 16 ${pad.top + plotH / 2})`}
          >
            {view.yAxis}
          </text>

          {/* Points */}
          {points.map((p, idx) => {
            const cx = xFor(p.x);
            const cy = yFor(p.y);
            const r = 5 + Math.sqrt(p.marketCap / maxCap) * 11;
            const isTopLeft = p.y >= medY && p.x <= medX;
            const isHovered = hovered === p.ticker;
            const fill = isTopLeft
              ? "var(--positive)"
              : p.y >= medY
                ? "var(--amber)"
                : "var(--sbc)";
            const showLabel = idx < 12 || isHovered;
            return (
              <a
                key={p.ticker}
                href={`/t/${p.ticker}`}
                aria-label={`Open ${p.ticker} workspace`}
                onMouseEnter={() => setHovered(p.ticker)}
                onFocus={() => setHovered(p.ticker)}
              >
                <circle
                  cx={cx}
                  cy={cy}
                  r={isHovered ? r + 2 : r}
                  fill={fill}
                  fillOpacity={isHovered ? 0.95 : 0.72}
                  stroke="var(--surface)"
                  strokeWidth={isHovered ? 2 : 1.2}
                />
                {showLabel && (
                  <text
                    x={cx}
                    y={cy - r - 4}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight="700"
                    fill="var(--text-primary)"
                    className="font-mono-num"
                  >
                    {p.ticker}
                  </text>
                )}
              </a>
            );
          })}
        </svg>
      </div>

      {hoveredItem && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3.5 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-mono-num font-bold text-[var(--amber)]">{hoveredItem.ticker}</span>
            <span className="font-medium text-[var(--text-primary)]">{hoveredItem.name}</span>
            <span className="font-mono-num text-[var(--text-secondary)]">
              Mkt Cap {formatCurrencyCompact(hoveredItem.marketCap)}
            </span>
            {viewKey === "priced" ? <>
              <span className="font-mono-num text-[var(--text-secondary)]">
                True FCF {formatPct(hoveredItem.trueFcfMargin)}
              </span>
              <span className="font-mono-num text-[var(--text-secondary)]">
                Priced-In {formatPct(hoveredItem.impliedCagr)}/yr
              </span>
            </> : <>
              <span className="font-mono-num text-[var(--text-secondary)]">
                Revenue {formatPct(hoveredItem.salesGrowth, true)}/yr
              </span>
              <span className="font-mono-num text-[var(--text-secondary)]">
                Stock Comp {formatPct(hoveredItem.sbcPctRevenue)}
              </span>
            </>}
          </div>
          <Link
            href={`/t/${hoveredItem.ticker}`}
            prefetch={false}
            className="inline-flex items-center gap-1 font-semibold text-[var(--amber)] hover:underline"
          >
            Open workspace
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      )}
    </section>
  );
}
