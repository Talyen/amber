"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, Link2 } from "lucide-react";
import type { ArenaPortfolioView, EquityCurvePoint } from "@/data/arena-repository";
import { deliverCanvasCard, wrapCanvasLines, type CardDeliveryMode } from "@/lib/export-card";
import { formatPct } from "@/lib/finance";
import { SITE_HOST } from "@/lib/site";

interface ArenaScorecardActionsProps {
  portfolio: ArenaPortfolioView;
  spyReturnPct?: number;
}

export function ArenaScorecardExport({
  portfolio,
  spyReturnPct,
}: ArenaScorecardActionsProps) {
  const [status, setStatus] = useState<"idle" | "copied-png" | "copied-link" | "downloaded" | "failed">("idle");

  useEffect(() => {
    if (status === "idle" || status === "failed") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  const [manualLink, setManualLink] = useState("");
  const linkField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (manualLink) {
      linkField.current?.focus();
      linkField.current?.select();
    }
  }, [manualLink]);

  async function handleExport(mode: CardDeliveryMode) {
    const width = 1200;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    const ctx = canvas.getContext("2d");
    if (!ctx) return setStatus("failed");
    const titleFont = '700 36px "Inter", system-ui, sans-serif';
    const thesisFont = '400 17px "Inter", system-ui, sans-serif';
    const contentWidth = width - 144;
    ctx.font = titleFont;
    const titleLines = wrapCanvasLines(ctx, portfolio.title, contentWidth, Infinity);
    ctx.font = thesisFont;
    const thesisLines = wrapCanvasLines(ctx, portfolio.thesis, contentWidth, Infinity);
    const returnY = 160 + titleLines.length * 44;
    const thesisY = returnY + 64;
    const holdingsY = thesisY + thesisLines.length * 24 + 22;
    const height = Math.max(630, holdingsY + 18 + portfolio.positions.length * 50 + 85);
    canvas.height = height;

    const isDark =
      document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);

    const bg = isDark ? "#0b0c0e" : "#fafaf9";
    const surface = isDark ? "#111317" : "#ffffff";
    const border = isDark ? "#23262e" : "#e6e4e0";
    const textPrimary = isDark ? "#f2f2f3" : "#151517";
    const textSecondary = isDark ? "#9ca0ab" : "#52525b";
    const amber = isDark ? "#e5a03c" : "#b45309";
    const pos = isDark ? "#4ade80" : "#15803d";
    const neg = isDark ? "#f87171" : "#b91c1c";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // Outer card
    ctx.fillStyle = surface;
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(36, 36, width - 72, height - 72, 16);
    ctx.fill();
    ctx.stroke();

    // Header eyebrow
    ctx.fillStyle = amber;
    ctx.font = '700 14px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(
      `AMBER PORTFOLIO ARENA / ${portfolio.handle.toUpperCase()}`,
      72,
      86
    );

    // Title
    ctx.fillStyle = textPrimary;
    ctx.font = titleFont;
    titleLines.forEach((line, i) => ctx.fillText(line, 72, 130 + i * 44, contentWidth));

    // Return big KPI
    const retColor =
      portfolio.totalReturnPct > 0
        ? pos
        : portfolio.totalReturnPct < 0
          ? neg
          : textPrimary;
    ctx.fillStyle = retColor;
    ctx.font = '700 64px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = "right";
    ctx.fillText(formatPct(portfolio.totalReturnPct, true), width - 72, returnY, contentWidth);

    if (typeof spyReturnPct === "number") {
      const alpha = portfolio.totalReturnPct - spyReturnPct;
      ctx.fillStyle = alpha >= 0 ? pos : textSecondary;
      ctx.font = '600 16px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(
        `${formatPct(alpha, true)} vs S&P 500 (${formatPct(spyReturnPct, true)})`,
        width - 72,
        returnY + 27, contentWidth
      );
    }
    ctx.textAlign = "left";

    // Thesis
    ctx.fillStyle = textSecondary;
    ctx.font = thesisFont;
    thesisLines.forEach((line, i) => ctx.fillText(line, 72, thesisY + i * 24, contentWidth));

    // Holdings grid
    ctx.fillStyle = textSecondary;
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText("HOLDINGS & PERFORMANCE", 72, holdingsY);

    portfolio.positions.forEach((p, idx) => {
      const y = holdingsY + 18 + idx * 50;
      ctx.fillStyle = bg;
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(72, y, width - 144, 40, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = amber;
      ctx.font = '700 15px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(p.ticker, 92, y + 25);

      ctx.fillStyle = textPrimary;
      ctx.font = '500 14px "Inter", system-ui, sans-serif';
      ctx.fillText(p.companyName.slice(0, 34), 190, y + 25);

      ctx.fillStyle = textSecondary;
      ctx.font = '500 14px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(`${p.weightPct.toFixed(1)}% weight`, 680, y + 25);

      ctx.textAlign = "right";
      ctx.fillStyle = p.returnPct > 0 ? pos : p.returnPct < 0 ? neg : textSecondary;
      ctx.font = '700 15px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(formatPct(p.returnPct, true), width - 92, y + 25);
      ctx.textAlign = "left";
    });

    // Footer
    ctx.fillStyle = textSecondary;
    ctx.font = '500 13px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(
      `Started ${portfolio.lockedAt.slice(0, 10)} | ${SITE_HOST}/arena/${portfolio.id}`,
      72,
      height - 60
    );

    const res = await deliverCanvasCard(
      canvas,
      `amber-arena-${portfolio.handle.toLowerCase()}.png`,
      mode
    );
    setStatus(res === "copied" ? "copied-png" : res);
  }

  async function handleCopyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setManualLink("");
      setStatus("copied-link");
    } catch {
      setManualLink(window.location.href);
    }
  }

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => handleExport("copy").catch(() => setStatus("failed"))}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--amber-border)] bg-[var(--amber-soft)] px-2.5 text-xs font-semibold text-[var(--amber)] transition-opacity hover:opacity-90 cursor-pointer"
      >
        {status === "copied-png" ? (
          <>
            <Check className="h-3.5 w-3.5 text-[var(--positive)]" aria-hidden="true" />
            Copied PNG
          </>
        ) : (
          <>
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            Copy Scorecard
          </>
        )}
      </button>

      <button
        type="button"
        onClick={handleCopyLink}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {status === "copied-link" ? (
          <>
            <Check className="h-3.5 w-3.5 text-[var(--positive)]" aria-hidden="true" />
            Copied Link
          </>
        ) : (
          <>
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
            Share Link
          </>
        )}
      </button>

      <button
        type="button"
        onClick={() => handleExport("download").catch(() => setStatus("failed"))}
        aria-label="Download scorecard PNG"
        title="Download PNG"
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--surface)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        {status === "downloaded" ? (
          <Check className="h-3.5 w-3.5 text-[var(--positive)]" aria-hidden="true" />
        ) : (
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      {manualLink && (
        <label className="w-full text-xs text-[var(--text-secondary)]">
          Copy this scorecard link
          <input ref={linkField} readOnly value={manualLink} onFocus={event => event.target.select()}
            className="mt-1 block w-full rounded border border-[var(--border)] p-2" />
        </label>
      )}
      {status === "failed" && <p role="alert" className="w-full text-xs text-[var(--negative)]">Could not export the scorecard PNG. Please try again.</p>}
    </div>
  );
}

export function ArenaBenchmarkCard({
  portfolioReturnPct,
  spyReturnPct,
  periodLabel,
  curvePoints = [],
}: {
  portfolioReturnPct: number;
  spyReturnPct: number;
  periodLabel: string;
  curvePoints?: EquityCurvePoint[];
}) {
  const alpha = portfolioReturnPct - spyReturnPct;
  const low = Math.min(0, portfolioReturnPct, spyReturnPct);
  const range = Math.max(0, portfolioReturnPct, spyReturnPct) - low || 1;
  function barStyle(value: number) {
    return {
      marginLeft: `${100 * (Math.min(0, value) - low) / range}%`,
      width: `${100 * Math.abs(value) / range}%`,
    };
  }

  const hasCurve = curvePoints.length >= 2;
  const W = 740;
  const H = 180;
  const pad = { top: 18, right: 54, bottom: 26, left: 46 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  let portPath = "";
  let spyPath = "";
  let zeroY = pad.top + plotH / 2;
  let minVal = 0;
  let maxVal = 0;

  if (hasCurve) {
    const vals = curvePoints.flatMap((p) => [p.portfolioPct, p.spyPct, 0]);
    minVal = Math.min(...vals);
    maxVal = Math.max(...vals);
    const span = Math.max(2, maxVal - minVal);
    minVal -= span * 0.1;
    maxVal += span * 0.1;
    const adjSpan = maxVal - minVal;

    const xFor = (i: number) =>
      pad.left + (i / (curvePoints.length - 1)) * plotW;
    const yFor = (v: number) =>
      pad.top + plotH - ((v - minVal) / adjSpan) * plotH;

    zeroY = yFor(0);
    portPath = curvePoints
      .map((p, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(p.portfolioPct).toFixed(1)}`)
      .join(" ");
    spyPath = curvePoints
      .map((p, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(p.spyPct).toFixed(1)}`)
      .join(" ");
  }

  return (
    <section className="mt-6 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Performance vs. S&amp;P 500 ({periodLabel})
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
            {alpha === 0
              ? "Matched the S&P 500 over this period."
              : `${alpha > 0 ? "Outperforming" : "Trailing"} the S&P 500 by ${Math.abs(alpha).toFixed(2)} percentage points over this period.`}
          </p>
        </div>
        {alpha > 0 && (
          <span className="inline-flex rounded-md bg-[var(--surface-subtle)] px-2.5 py-1 text-xs font-semibold text-[var(--positive)] ring-1 ring-inset ring-[var(--border-strong)]">
            Beat S&amp;P 500 ({formatPct(alpha, true)})
          </span>
        )}
      </div>

      {hasCurve ? (
        <div className="mt-4 overflow-x-auto">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="h-auto w-full min-w-[440px]"
            role="img"
            aria-label="Portfolio cumulative return curve vs S&P 500"
          >
            <line
              x1={pad.left}
              y1={zeroY}
              x2={pad.left + plotW}
              y2={zeroY}
              stroke="var(--border-strong)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <text
              x={pad.left - 8}
              y={zeroY + 3.5}
              textAnchor="end"
              fontSize="10"
              fill="var(--text-muted)"
              className="font-mono-num"
            >
              0%
            </text>
            <text
              x={pad.left - 8}
              y={pad.top + 4}
              textAnchor="end"
              fontSize="10"
              fill="var(--text-muted)"
              className="font-mono-num"
            >
              {formatPct(maxVal, true, 0)}
            </text>
            <text
              x={pad.left - 8}
              y={pad.top + plotH}
              textAnchor="end"
              fontSize="10"
              fill="var(--text-muted)"
              className="font-mono-num"
            >
              {formatPct(minVal, true, 0)}
            </text>

            {/* S&P 500 dashed benchmark line */}
            <path
              d={spyPath}
              fill="none"
              stroke="var(--text-muted)"
              strokeWidth="1.6"
              strokeDasharray="4 4"
              opacity="0.75"
            />

            {/* Portfolio cumulative return line */}
            <path
              d={portPath}
              fill="none"
              stroke="var(--amber)"
              strokeWidth="2.4"
              strokeLinejoin="round"
              strokeLinecap="round"
            />

            {/* Start and end date labels */}
            <text
              x={pad.left}
              y={H - 6}
              fontSize="10"
              fill="var(--text-muted)"
              className="font-mono-num"
            >
              {curvePoints[0].date}
            </text>
            <text
              x={pad.left + plotW}
              y={H - 6}
              textAnchor="end"
              fontSize="10"
              fill="var(--text-muted)"
              className="font-mono-num"
            >
              {curvePoints[curvePoints.length - 1].date}
            </text>
          </svg>
          <div className="mt-2 flex flex-wrap items-center gap-4 text-[11px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3.5 bg-[var(--amber)]" />
              Portfolio ({formatPct(portfolioReturnPct, true)})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3.5 border-t border-dashed border-[var(--text-muted)]" />
              S&amp;P 500 ({formatPct(spyReturnPct, true)})
            </span>
          </div>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--text-primary)]">This Portfolio</span>
              <span
                className={`font-mono-num font-semibold ${
                  portfolioReturnPct >= 0 ? "text-[var(--positive)]" : "text-[var(--negative)]"
                }`}
              >
                {formatPct(portfolioReturnPct, true)}
              </span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  ...barStyle(portfolioReturnPct),
                  backgroundColor:
                    portfolioReturnPct >= 0 ? "var(--amber)" : "var(--negative)",
                }}
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">S&amp;P 500 (SPY)</span>
              <span className="font-mono-num font-medium text-[var(--text-secondary)]">
                {formatPct(spyReturnPct, true)}
              </span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
              <div
                className="h-full rounded-full bg-[var(--text-muted)] opacity-55 transition-all"
                style={barStyle(spyReturnPct)}
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
