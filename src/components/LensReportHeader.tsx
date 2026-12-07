"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import type { ExploreEntry } from "@/data/search-index";
import { deliverCanvasCard, type CardDeliveryMode } from "@/lib/export-card";
import { formatCurrencyCompact, formatPct } from "@/lib/finance";
import { SITE_HOST } from "@/lib/site";
import { trackDistribution } from "@/lib/distribution";

interface LensReportHeaderProps {
  lensId: string;
  title: string;
  subtitle: string;
  whyItMatters: string;
  totalUniverse: number;
  matches: ExploreEntry[];
}

const researchLinks: Partial<Record<string, { href: string; label: string }>> = {
  "hidden-dilution": {
    href: "/research/hidden-dilution",
    label: "How stock comp changes cash flow at CrowdStrike, Palo Alto Networks, and Palantir",
  },
  "buyback-cannibals": {
    href: "/research/buyback-cannibals",
    label: "The buyback cannibals shrinking their share counts fastest",
  },
};

export function LensReportHeader({
  lensId,
  title,
  subtitle,
  whyItMatters,
  totalUniverse,
  matches,
}: LensReportHeaderProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "downloaded" | "failed" | "csv">("idle");
  const top10 = matches.slice(0, 10);
  const year = new Date().getFullYear();
  const research = researchLinks[lensId];

  useEffect(() => {
    if (status === "idle" || status === "failed") return;
    const timer = window.setTimeout(() => setStatus("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [status]);

  function handleDownloadCsv() {
    const headers = [
      "Ticker",
      "Company",
      "Sector",
      "Market Cap ($M)",
      "True FCF ($M)",
      "True FCF Margin (%)",
      "SBC % Revenue",
      "4Y Share Chg (%)",
      "Implied 10Y Growth (%)",
    ];
    const rows = matches.map((c) => [
      c.ticker,
      `"${c.name.replace(/"/g, '""')}"`,
      `"${c.sector.replace(/"/g, '""')}"`,
      Math.round(c.marketCap),
      c.scenarioBasis.equityLensOnly ? "" : Math.round(c.trueFcf),
      c.scenarioBasis.equityLensOnly ? "" : c.trueFcfMargin.toFixed(2),
      c.sbcPctRevenue.toFixed(2),
      c.netDilutionCagr.toFixed(2),
      c.impliedCagr !== null ? c.impliedCagr.toFixed(2) : "",
    ]);
    const csv = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `amber-${lensId}-${year}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    setStatus("csv");
  }

  async function handleExportTop10(mode: CardDeliveryMode) {
    const width = 1200;
    const height = 740;
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) return setStatus("failed");

    ctx.scale(scale, scale);
    const isDark =
      document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);

    const bg = isDark ? "#0B0C0E" : "#FAFAF9";
    const surface = isDark ? "#111317" : "#FFFFFF";
    const border = isDark ? "#23262E" : "#E6E4E0";
    const textPrimary = isDark ? "#F2F2F3" : "#151517";
    const textSecondary = isDark ? "#9CA0AB" : "#52525B";
    const amber = isDark ? "#E5A03C" : "#B45309";
    const sbcColor = isDark ? "#D97745" : "#C2410C";
    const posColor = isDark ? "#4ADE80" : "#15803D";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = surface;
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(24, 24, width - 48, height - 48, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = amber;
    ctx.font = '700 13px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(`AMBER ${year} RANKING  /  ${matches.length} OF ${totalUniverse} ISSUERS`, 56, 68);

    ctx.fillStyle = textPrimary;
    ctx.font = '700 32px "Inter", system-ui, sans-serif';
    ctx.fillText(`Top 10 ${title}`, 56, 110);

    ctx.fillStyle = textSecondary;
    ctx.font = '400 15px "Inter", system-ui, sans-serif';
    ctx.fillText(subtitle, 56, 138);

    // Column headers
    const headY = 178;
    ctx.fillStyle = textSecondary;
    ctx.font = '600 12px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText("#", 56, headY);
    ctx.fillText("COMPANY", 92, headY);
    ctx.textAlign = "right";
    ctx.fillText("MKT CAP", 640, headY);
    ctx.fillText("TRUE FCF %", 785, headY);
    ctx.fillText("SBC % REV", 925, headY);
    ctx.fillText("4Y SHARE CHG", 1075, headY);
    ctx.textAlign = "left";

    top10.forEach((c, idx) => {
      const y = 198 + idx * 44;
      ctx.fillStyle = idx % 2 === 0 ? bg : surface;
      ctx.beginPath();
      ctx.roundRect(48, y, width - 96, 36, 8);
      ctx.fill();

      ctx.fillStyle = textSecondary;
      ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(String(idx + 1).padStart(2, "0"), 60, y + 23);

      ctx.fillStyle = amber;
      ctx.font = '700 14px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText(c.ticker, 96, y + 23);

      ctx.fillStyle = textPrimary;
      ctx.font = '500 14px "Inter", system-ui, sans-serif';
      ctx.fillText(c.name.slice(0, 32), 182, y + 23);

      ctx.textAlign = "right";
      ctx.font = '600 13px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = textSecondary;
      ctx.fillText(formatCurrencyCompact(c.marketCap), 640, y + 23);

      ctx.fillStyle = amber;
      ctx.fillText(
        formatPct(c.scenarioBasis.equityLensOnly ? null : c.trueFcfMargin),
        785,
        y + 23
      );

      ctx.fillStyle = sbcColor;
      ctx.fillText(formatPct(c.sbcPctRevenue), 925, y + 23);

      ctx.fillStyle = c.netDilutionCagr < -0.5 ? posColor : textPrimary;
      ctx.fillText(formatPct(c.netDilutionCagr, true), 1075, y + 23);
      ctx.textAlign = "left";
    });

    ctx.fillStyle = textSecondary;
    ctx.font = '500 13px "Inter", system-ui, sans-serif';
    ctx.fillText("Source: SEC EDGAR XBRL (updated nightly)", 56, height - 44);
    ctx.textAlign = "right";
    ctx.fillStyle = amber;
    ctx.font = '700 13px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillText(`${SITE_HOST}/lenses/${lensId}`, width - 56, height - 44);

    const res = await deliverCanvasCard(
      canvas,
      `amber-top-10-${lensId}-${year}.png`,
      mode
    );
    if (res !== "failed") trackDistribution(res === "copied" ? "chart_copy" : "chart_download");
    setStatus(res);
  }

  return (
    <section className="pt-2 sm:pt-4">
      <div>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="max-w-2xl">
            <h1 className="text-4xl font-semibold tracking-[-0.035em] text-[var(--text-primary)] sm:text-5xl">
              {title}
            </h1>
            <p className="mt-2 text-base text-[var(--text-secondary)]" title={whyItMatters}>
              {subtitle}
            </p>
            {research && (
              <Link href={research.href} className="mt-2 inline-block text-sm font-medium text-[var(--amber)] underline-offset-4 hover:underline">
                {research.label}
              </Link>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleExportTop10("copy").catch(() => setStatus("failed"))}
              className="btn-pill"
            >
              {status === "copied" || status === "downloaded" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
                  {status === "copied" ? "Copied Top 10 PNG" : "Downloaded Top 10 PNG"}
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy Top 10 PNG
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleDownloadCsv}
              className="btn-pill"
            >
              {status === "csv" ? (
                <>
                  <Check className="h-3.5 w-3.5 text-[var(--positive)]" />
                  CSV Exported
                </>
              ) : (
                <>
                  <Download className="h-3.5 w-3.5" />
                  Download CSV
                </>
              )}
            </button>
          </div>
        </div>

        {status === "failed" && <p role="alert" className="mt-2 text-xs text-[var(--negative)]">Could not export the ranking PNG. Please try again.</p>}
      </div>
    </section>
  );
}
